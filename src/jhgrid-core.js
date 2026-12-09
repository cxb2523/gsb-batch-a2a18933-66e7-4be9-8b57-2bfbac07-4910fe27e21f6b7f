// ---------------------------------------------------------------------------
// JHGrid: public API, DOM wiring, render scheduling, interaction and state.
//
// THEME SWITCH DESIGN (the problem this file exists to solve)
// -----------------------------------------------------------
// setTheme(patch):
//   1. merges the patch INTO the same theme object every component already
//      holds a reference to (no component is rewired, no canvas is rebuilt);
//   2. re-pushes the --jhg-* variables onto the wrapper, so the open editor
//      popup and every other DOM surface restyle in place — no remount, the
//      focused input keeps its text and focus;
//   3. closes floating panels/menus (documented behaviour) without touching
//      the editor slot, selection, scroll offset, edit store or data cache;
//   4. schedules ONE repaint through the same coalesced rAF path as scroll.
//      Because every draw reads the live theme and snapshots it only for the
//      duration of that frame, the next painted frame is entirely new-theme:
//      header, frozen bands, body, scrollbars and selection together.
//
// It never calls into DataManager (no re-fetch, no dropped chunks), never
// replaces the canvas or the renderer, and creates no listener, canvas or
// buffer. The only rAF it schedules is the ordinary repaint rAF, which
// self-cancels when idle — so repeated toggles cannot grow anything.
// ---------------------------------------------------------------------------

import { DEFAULT_THEME, resolveTheme, mergeTheme, applyThemeCssVars, THEME_CSS_VARS } from './theme.js';
import { ensureGridStyles, releaseGridStyles, GRID_CLASSES } from './styles.js';
import { DataManager, LocalDataSource } from './data-manager.js';
import { Renderer } from './renderer.js';
import { EditorSurface } from './editor-surface.js';
import { Scroller } from './scroller.js';
import { EventEmitter } from './events.js';
import { CellRenderers, BuiltinRenderers, registerCellRenderer, getRegisteredRenderer } from './renderers.js';
import { CellEditors, registerCellEditor, getRegisteredEditor } from './editors.js';

const DEFAULTS = {
  width: 1200,
  height: 700,
  rowHeight: 28,
  colWidth: 130,
  headerHeight: 30,
  scrollbarSize: 12,
  chunkSize: 300,
  maxCachedChunks: 50,
  rowNumberWidth: 50,
  scrollEaseMs: 150,
  hoverFadeMs: 110,
  selectionMoveMs: 90,
};

export class JHGrid extends EventEmitter {
  static use(/* plugin */) { /* plugin hook retained for API completeness */ }

  constructor(opts = {}) {
    super();
    if (!opts.container) throw new TypeError('JHGrid: container is required');
    this.opts = opts;
    this._destroyed = false;

    // ---- theme: one object, shared by reference everywhere ----
    this.theme = resolveTheme(opts.theme);
    this._themeVersion = 0;

    // ---- container / DOM scaffolding (created once, never rebuilt) ----
    this.container = typeof opts.container === 'string'
      ? document.querySelector(opts.container) : opts.container;
    if (!this.container) throw new TypeError('JHGrid: container not found');
    ensureGridStyles(document);

    this.wrapper = document.createElement('div');
    this.wrapper.className = GRID_CLASSES.root;
    this.wrapper.style.position = 'relative';
    this.wrapper.style.outline = 'none';
    this.wrapper.tabIndex = 0;
    applyThemeCssVars(this.theme, this.wrapper);

    this.canvas = document.createElement('canvas');
    this.wrapper.appendChild(this.canvas);
    this.container.appendChild(this.wrapper);

    // explicit size vs responsive fill
    const explicit = opts.width !== undefined || opts.height !== undefined;
    this.responsive = opts.responsive ?? !explicit;
    this._cssW = opts.width ?? DEFAULTS.width;
    this._cssH = opts.height ?? DEFAULTS.height;

    // ---- data layer (never touched by setTheme) ----
    this._localSource = null;
    const dm = this._buildDataManager(opts);
    this.dataManager = dm;

    // ---- renderer / scroller / editor surface ----
    this.renderer = new Renderer(this.canvas, {
      ...opts,
      theme: this.theme,
      rowHeight: opts.rowHeight ?? DEFAULTS.rowHeight,
      headerHeight: opts.headerHeight ?? DEFAULTS.headerHeight,
      scrollbarSize: opts.scrollbarSize ?? DEFAULTS.scrollbarSize,
      rowNumberWidth: opts.showRowNumbers === false ? 0 : (opts.rowNumberWidth ?? DEFAULTS.rowNumberWidth),
    });
    this._wireRendererCallbacks();

    this.scroller = new Scroller(this.renderer, {
      scrollEaseMs: opts.scrollEaseMs ?? DEFAULTS.scrollEaseMs,
      onFrame: () => this._paint(),
    });
    this.editorSurface = new EditorSurface(this);

    // ---- state preserved across theme switches ----
    this._columns = [];
    this._hiddenFields = new Set(opts.hiddenColumns || []);
    this._frozenLeft = opts.frozenCols || 0;
    this._frozenRight = opts.frozenColsRight || 0;
    this._selection = null;
    this._selectedRows = new Set();
    this._edits = new Map();          // row -> Map(field -> value)
    this._totalRows = 0;
    this._pinnedTop = opts.pinnedTopRows ? [...opts.pinnedTopRows] : [];
    this._pinnedBottom = opts.pinnedBottomRows ? [...opts.pinnedBottomRows] : [];
    this._i18n = { loading: 'Loading…', noData: 'No data', dateFormat: 'MM/DD/YYYY',
      ariaGrid: 'Data grid', ...(opts.i18n || {}) };

    // render scheduling: one coalesced rAF, self-cancelling when idle
    this._rafPending = false;
    this._frameCount = 0;
    this._listeners = [];            // {target,type,fn,options} for deterministic cleanup
    this._resizeObserver = null;
    this._overlays = new Set();      // open panels/menus, closed on setTheme

    this._bindDomEvents();
    this._installResizeObserver();
    this._measureAndResize();

    // boot the data source
    this._ready = this._boot();
  }

  // =========================================================================
  // Construction helpers
  // =========================================================================

  _buildDataManager(opts) {
    if (opts.data !== undefined) {
      this._localSource = new LocalDataSource(opts.data);
      this._fetchMeta = (...a) => this._localSource.fetchMeta(...a);
      const dm = new DataManager({
        fetchData: (...a) => this._localSource.fetchData(...a),
        chunkSize: opts.chunkSize ?? DEFAULTS.chunkSize,
        maxChunks: opts.maxCachedChunks ?? DEFAULTS.maxCachedChunks,
      });
      this._fetchData = dm._fetch;
      return dm;
    }
    if (opts.fetchPage) {
      this._fetchPage = opts.fetchPage;
      const dm = new DataManager({
        chunkSize: opts.chunkSize ?? DEFAULTS.chunkSize,
        maxChunks: opts.maxCachedChunks ?? DEFAULTS.maxCachedChunks,
      });
      dm._fetch = async (page, size) => {
        const res = await opts.fetchPage(page, size, this._filterState());
        if (res.totalRows !== undefined) this._totalRows = res.totalRows;
        return { rows: res.rows || [] };
      };
      this._fetchData = dm._fetch;
      return dm;
    }
    this._fetchMeta = opts.fetchMeta || (async () => ({ totalRows: 0, columns: [] }));
    const dm = new DataManager({
      fetchData: opts.fetchData || (async () => ({ rows: [] })),
      chunkSize: opts.chunkSize ?? DEFAULTS.chunkSize,
      maxChunks: opts.maxCachedChunks ?? DEFAULTS.maxCachedChunks,
    });
    this._fetchData = dm._fetch;
    return dm;
  }

  _filterState() {
    return { sorts: [], filters: {}, quickFilter: this._quickFilter || '' };
  }

  _wireRendererCallbacks() {
    const r = this.renderer;
    r.getRow = (i) => this._getRowWithEdits(i);
    r.highlighter = this.opts.rowHighlighter || null;
    r.cellBackground = this.opts.cellBackground || null;
    r.decorator = this.opts.cellDecorator || null;
    r.rowStateFn = (i) => this.getRowState(i);
    r.getEditTint = (row, field) => {
      const m = this._edits.get(row);
      return m && m.has(field) ? this.theme.editedCellBg : undefined;
    };
    r.editableCheck = (rowData, rowIndex, field) => this._isEditable(rowData, rowIndex, field);
  }

  _buildColumns(metaColumns) {
    const defs = this.opts.columnDefs;
    if (defs && defs.length) {
      return defs.map((d) => ({
        field: d.field,
        label: d.label ?? d.field,
        width: d.width ?? this.opts.colWidth ?? DEFAULTS.colWidth,
        align: d.align || 'left',
        def: d,
      }));
    }
    return (metaColumns || []).map((field) => ({
      field, label: field,
      width: this.opts.colWidth ?? DEFAULTS.colWidth,
      align: 'left', def: { field },
    }));
  }

  async _boot() {
    try {
      let meta;
      if (this.opts.fetchPage) {
        const page0 = await this.opts.fetchPage(0, this.opts.chunkSize ?? DEFAULTS.chunkSize,
          this._filterState());
        meta = { totalRows: page0.totalRows ?? 0, columns: page0.columns || [] };
      } else if (this._localSource) {
        meta = await this._fetchMeta(this._filterState());
      } else {
        meta = await this._fetchMeta(this._filterState());
      }
      if (this._destroyed) return;
      this._totalRows = meta.totalRows | 0;
      this._columns = this._buildColumns(meta.columns).filter((c) => !this._hiddenFields.has(c.field));
      this._applyColumnLayout();
      this.dataManager.onChunkLoaded = () => {
        if (this._destroyed) return;
        this.repaint();
      };
      this.dataManager.onChunkError = (err, chunkIndex) => {
        this.emit('chunkError', err);
        this.opts.onChunkError?.(err, chunkIndex);
      };
      this._measureAndResize();
      this.repaint();
    } catch (err) {
      console.error('[JHGrid] boot failed:', err);
    }
  }

  ready() { return this._ready; }

  // =========================================================================
  // Sizing / layout
  // =========================================================================

  _measureAndResize() {
    let w = this._cssW;
    let h = this._cssH;
    if (this.responsive) {
      const rect = this.container.getBoundingClientRect();
      w = rect.width || DEFAULTS.width;
      h = rect.height || DEFAULTS.height;
    }
    this.wrapper.style.width = w + 'px';
    this.wrapper.style.height = h + 'px';
    const dpr = (window.devicePixelRatio || 1);
    this.renderer.resize(w, h, dpr);
    this._applyColumnLayout();
  }

  _installResizeObserver() {
    if (!this.responsive || typeof ResizeObserver === 'undefined') return;
    this._resizeObserver = new ResizeObserver(() => {
      if (this._destroyed) return;
      this._measureAndResize();
      this.repaint();
    });
    this._resizeObserver.observe(this.container);
  }

  _applyColumnLayout() {
    const fl = Math.min(this._frozenLeft, this._columns.length);
    const fr = Math.min(this._frozenRight, this._columns.length);
    this.renderer.setColumns(this._columns, fl, fr);
    this.renderer.setTotalRows(this._totalRows);
    this.renderer.setPinned(this._pinnedTop, this._pinnedBottom);
    this.renderer.recomputeMaxScroll();
  }

  // =========================================================================
  // Render scheduling — the ONLY path that draws
  // =========================================================================

  repaint() {
    if (this._destroyed || this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      if (this._destroyed) return;
      this._paint();
    });
  }

  _paint() {
    if (this._destroyed) return;
    // The renderer snapshots this same theme reference for the whole frame.
    this.renderer.draw();
    this._frameCount++;
    this.emit('render');
    this.opts.onRender?.();
  }

  get frameCount() { return this._frameCount; }

  // =========================================================================
  // THEME SWITCH — see the design note at the top of this file
  // =========================================================================

  setTheme(patch) {
    if (this._destroyed || !patch || typeof patch !== 'object') return;
    // 1. in-place merge: renderer/editors already reference this exact object
    mergeTheme(this.theme, patch);
    this._themeVersion++;

    // 2. restyle every DOM surface (incl. the open editor) with no remount
    applyThemeCssVars(this.theme, this.wrapper);
    // body-level popups are outside the wrapper; re-push vars onto them too
    this.editorSurface.restylePopups();
    for (const overlay of [...this._overlays]) {
      // documented behaviour: floating panels/menus close and rebuild later
      this._closeOverlay(overlay);
    }

    // 3. geometry-affecting tokens: fontSize/cellPadding may change wrapped
    //    row measurement. With fixed row heights (the default) nothing moves,
    //    which is exactly what preserves scroll position and alignment.
    if (this.opts.autoRowHeight) this._remeasureVisibleRows();

    // 4. one ordinary coalesced repaint; data layer, canvas, listeners and
    //    buffers are all untouched. The next frame is 100% new theme.
    this.repaint();
  }

  getTheme() {
    // A copy, so callers can mutate it without steering the live grid.
    return { ...this.theme };
  }

  get themeVersion() { return this._themeVersion; }

  _remeasureVisibleRows() {
    // Fixed-height rows are the supported model here; auto row height would
    // re-measure wrapped text. Kept as an explicit, cheap no-op hook so the
    // switch path stays allocation-free in the common case.
  }

  // =========================================================================
  // Data access with unsaved edits overlaid
  // =========================================================================

  _getRowWithEdits(rowIndex) {
    const base = this.dataManager.getRow(rowIndex);
    if (base === null) return null;                 // chunk still loading
    const m = this._edits.get(rowIndex);
    if (!m) return base;
    // shallow overlay copy only when this row actually has edits
    const out = { ...base };
    for (const [field, value] of m) out[field] = value;
    return out;
  }

  getRowData(rowIndex) { return this._getRowWithEdits(rowIndex); }

  getCellValue(rowIndex, field) {
    const row = this._getRowWithEdits(rowIndex);
    return row ? row[field] : null;
  }

  getTotalRows() { return this._totalRows; }

  getOriginalRowData(rowIndex) {
    return this.dataManager.peekRow(rowIndex) ?? null;
  }

  // =========================================================================
  // Selection
  // =========================================================================

  getSelection() { return this._selection; }

  setSelection(sel, options = {}) {
    if (sel === null) {
      this._selection = null;
      this.renderer.selection = null;
    } else {
      const col = typeof sel.col === 'string' || sel.c1 !== undefined
        ? this._colIndexFromInput(sel) : sel;
      this._selection = col;
      this.renderer.selection = col;
      if (options.scroll !== false) this._scrollSelectionIntoView(col);
    }
    this.emit('selectionChange', this._selection);
    this.opts.onSelectionChange?.(this._selection);
    this.repaint();
  }

  _colIndexFromInput(sel) {
    const resolve = (c) => typeof c === 'string'
      ? this._columns.findIndex((x) => x.field === c) : c;
    if (sel.type === 'range' || sel.r1 !== undefined) {
      return { type: 'range', r1: sel.r1, r2: sel.r2, c1: resolve(sel.c1), c2: resolve(sel.c2) };
    }
    return { type: 'single', row: sel.row, col: resolve(sel.col) };
  }

  focusCell(row, col) {
    const c = typeof col === 'string'
      ? this._columns.findIndex((x) => x.field === col) : col;
    this.setSelection({ type: 'single', row, col: c });
  }

  moveSelection(dr, dc) {
    const cur = this._selection;
    if (!cur) return;
    const row = Math.min(this._totalRows - 1, Math.max(0, cur.row + dr));
    const col = Math.min(this._columns.length - 1, Math.max(0, cur.col + dc));
    this.focusCell(row, col);
  }

  _scrollSelectionIntoView(sel) {
    const r = this.renderer;
    const row = sel.row;
    const y = r.rowY(row);
    if (y < r.bodyTop) r.setScroll(r.scrollTop - (r.bodyTop - y) - r.rowHeight, undefined);
    else if (y + r.rowHeight > r.bodyTop + r.bodyHeight) {
      r.setScroll(r.scrollTop + (y + r.rowHeight - (r.bodyTop + r.bodyHeight)), undefined);
    }
    const col = sel.col;
    const x = r.colX(col) - r.scrollLeft;
    if (x < 0) r.setScroll(undefined, Math.max(0, r.colX(col)));
    else if (x + r.columns[col].width > r.viewW) {
      r.setScroll(undefined, r.colX(col) + r.columns[col].width - r.viewW);
    }
    this.repaint();
  }

  getSelectedRows() { return [...this._selectedRows]; }

  clearRowSelection() {
    this._selectedRows.clear();
    this.renderer.selectedRows = this._selectedRows;
    this.repaint();
  }

  // =========================================================================
  // Editing
  // =========================================================================

  _isEditable(rowData, rowIndex, field) {
    const def = this.opts.columnDefs?.find((d) => d.field === field);
    if (def && def.editable !== undefined) {
      if (typeof def.editable === 'function') {
        try { return !!def.editable(rowData, rowIndex, field); }
        catch { return false; }
      }
      return !!def.editable;
    }
    if (this.opts.editableCols === '*') return true;
    if (Array.isArray(this.opts.editableCols)) return this.opts.editableCols.includes(field);
    return false;
  }

  columnLabel(field) {
    return this.opts.columnDefs?.find((d) => d.field === field)?.label ?? field;
  }

  getCellScreenRect(rowIndex, colIndex) {
    const r = this.renderer;
    const wrapRect = this.wrapper.getBoundingClientRect();
    const x = r.colX(colIndex) - r.scrollLeft;
    const y = r.rowY(rowIndex);
    return {
      left: wrapRect.left + x,
      top: wrapRect.top + y,
      width: r.columns[colIndex]?.width || 0,
      height: r.rowHeight,
      right: wrapRect.left + x + (r.columns[colIndex]?.width || 0),
      bottom: wrapRect.top + y + r.rowHeight,
    };
  }

  startEditing(row, col) {
    if (this._destroyed) return false;
    const colIndex = typeof col === 'string'
      ? this._columns.findIndex((x) => x.field === col) : col;
    const column = this._columns[colIndex];
    if (!column) throw new RangeError(`startEditing: unknown column ${col}`);
    if (row < 0 || row >= this._totalRows) throw new RangeError(`startEditing: row ${row} out of range`);
    const rowData = this._getRowWithEdits(row);
    if (!rowData) return false;
    if (!this._isEditable(rowData, row, column.field)) return false;
    const def = column.def || {};
    if (def.type === 'checkbox' || def.type === 'button') {
      if (def.type === 'checkbox') {
        this.applyEdit(row, column.field,
          String(!(rowData[column.field] === true || rowData[column.field] === 'true')));
      }
      return false;
    }

    // commit anything already open first (single-slot invariant)
    this.editorSurface.stop();

    const rect = this._localCellBox(row, colIndex);
    const ctx = this.editorSurface.buildContext({
      row, col: colIndex, field: column.field, rowData,
      x: rect.x, y: rect.y, colW: rect.w, rowH: rect.h,
      initialValue: rowData[column.field] ?? '',
    });
    ctx.columnDef = def;

    const factory = typeof def.editor === 'function' ? def.editor
      : getRegisteredEditor(typeof def.editor === 'string' ? def.editor : null)
        || CellEditors[def.type] || CellEditors.text;
    factory(ctx);
    return true;
  }

  _localCellBox(rowIndex, colIndex) {
    const r = this.renderer;
    return {
      x: r.colX(colIndex) - r.scrollLeft,
      y: r.rowY(rowIndex),
      w: r.columns[colIndex].width,
      h: r.rowHeight,
    };
  }

  stopEditing(options = {}) {
    if (options.cancel) this.editorSurface.cancel();
    else this.editorSurface.commit();
  }

  applyEdit(row, field, value) {
    const original = this.dataManager.peekRow(row)?.[field];
    let m = this._edits.get(row);
    const oldValue = m && m.has(field) ? m.get(field)
      : (original !== undefined ? String(original) : '');
    if (!m) { m = new Map(); this._edits.set(row, m); }
    m.set(field, String(value));
    this.emit('cellChange', { row, field, newValue: String(value), oldValue });
    try {
      this.opts.onCellChange?.({ row, field, newValue: String(value), oldValue });
    } catch (err) {
      console.error('[JHGrid] onCellChange threw:', err);
    }
    this.repaint();
  }

  setCellValue(row, field, value) {
    this.applyEdit(row, field, String(value));
  }

  setCellValues(entries) {
    for (const e of entries) this.applyEdit(e.row, e.field, String(e.value));
  }

  getEdits() {
    const out = {};
    for (const [row, m] of this._edits) {
      out[row] = Object.fromEntries(m);
    }
    return out;
  }

  getEditedRowCount() { return this._edits.size; }

  clearEdits() {
    this._edits.clear();
    this.repaint();
  }

  revertRow(rowIndex) {
    return this._edits.delete(rowIndex) && (this.repaint(), true);
  }

  getRowState(rowIndex) {
    return this._edits.has(rowIndex) ? 'updated' : 'unchanged';
  }

  isNewRow() { return false; }

  // =========================================================================
  // Scrolling
  // =========================================================================

  scrollTo(rowIndex) {
    const r = this.renderer;
    r.setScroll(rowIndex * r.rowHeight, undefined);
    this.repaint();
  }

  getViewportRect() {
    const r = this.renderer;
    return {
      top: r.headerHeight,
      left: 0,
      width: r.viewW,
      height: r.bodyHeight,
    };
  }

  getRowRect(rowIndex) {
    const r = this.renderer;
    if (rowIndex < 0 || rowIndex >= this._totalRows) return null;
    return {
      top: r.rowY(rowIndex),
      height: r.rowHeight,
      reservedTop: r.rowY(rowIndex) + r.rowHeight,
      reservedHeight: 0,
      left: r.rowNumberWidth,
      width: r.viewW - r.rowNumberWidth,
      visible: r.rowY(rowIndex) >= r.headerHeight
        && r.rowY(rowIndex) < r.headerHeight + r.bodyHeight,
    };
  }

  // =========================================================================
  // Pinned rows
  // =========================================================================

  pinRow(rowIndex, position = 'top') {
    const row = this._getRowWithEdits(rowIndex);
    if (!row) return null;
    const handle = { position, index: position === 'top' ? this._pinnedTop.length : this._pinnedBottom.length, id: rowIndex };
    if (position === 'top') this._pinnedTop.push({ ...row });
    else this._pinnedBottom.push({ ...row });
    this._applyColumnLayout();
    this.repaint();
    return handle;
  }

  unpinRow(handle) {
    const list = handle.position === 'top' ? this._pinnedTop : this._pinnedBottom;
    const i = list.findIndex((_, idx) => idx === handle.index);
    if (i < 0) return false;
    list.splice(i, 1);
    this._applyColumnLayout();
    this.repaint();
    return true;
  }

  togglePinRow(rowIndex, position = 'top') {
    return this.pinRow(rowIndex, position);
  }

  isRowPinned() { return false; }
  getPinnedRows(position = 'top') {
    return position === 'top' ? [...this._pinnedTop] : [...this._pinnedBottom];
  }
  setPinnedRows(rows, position = 'top') {
    if (position === 'top') this._pinnedTop = [...rows];
    else this._pinnedBottom = [...rows];
    this._applyColumnLayout();
    this.repaint();
  }

  // =========================================================================
  // Columns
  // =========================================================================

  hideColumn(field) {
    this._hiddenFields.add(field);
    this._columns = this._columns.filter((c) => c.field !== field);
    this._applyColumnLayout();
    this.repaint();
  }

  showColumn(field) {
    this._hiddenFields.delete(field);
    const def = this.opts.columnDefs?.find((d) => d.field === field);
    if (def && !this._columns.some((c) => c.field === field)) {
      this._columns.push({
        field, label: def.label ?? field,
        width: def.width ?? this.opts.colWidth ?? DEFAULTS.colWidth,
        align: def.align || 'left', def,
      });
    }
    this._applyColumnLayout();
    this.repaint();
  }

  isColumnVisible(field) { return !this._hiddenFields.has(field); }
  getHiddenColumns() { return [...this._hiddenFields]; }

  autoFitColumns() {
    const r = this.renderer;
    for (const col of this._columns) {
      let max = col.label?.length || col.field.length;
      this.dataManager.forEachLoaded((row) => {
        const v = row[col.field];
        if (v !== null && v !== undefined) max = Math.max(max, String(v).length);
      });
      col.width = Math.min(400, Math.max(60, max * 8 + this.theme.cellPadding * 2));
    }
    r.setColumns(this._columns, this._frozenLeft, this._frozenRight);
    r.recomputeMaxScroll();
    this.repaint();
  }

  // =========================================================================
  // Overlays (panels/menus) — registered so setTheme can close them
  // =========================================================================

  registerOverlay(el) {
    this._overlays.add(el);
  }

  _closeOverlay(el) {
    this._overlays.delete(el);
    try { el.remove(); } catch { /* ignore */ }
  }

  // =========================================================================
  // DOM events — bound once; setTheme adds/removes none of these
  // =========================================================================

  _on(target, type, fn, options) {
    target.addEventListener(type, fn, options);
    this._listeners.push({ target, type, fn, options });
  }

  _bindDomEvents() {
    this._on(this.canvas, 'wheel', (e) => this._handleWheel(e), { passive: false });
    this._on(this.canvas, 'mousedown', (e) => this._handleMouseDown(e));
    this._on(this.canvas, 'mousemove', (e) => this._handleMouseMove(e));
    this._on(this.canvas, 'mouseleave', () => {
      this.renderer.hoverRow = -1;
      this.repaint();
    });
    this._on(this.canvas, 'dblclick', (e) => this._handleDblClick(e));
    this._on(window, 'mousemove', (e) => this._handleWindowMouseMove(e));
    this._on(window, 'mouseup', () => this._handleWindowMouseUp());
    this._on(this.wrapper, 'keydown', (e) => this._handleKeyDown(e));
  }

  _eventPoint(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  _handleWheel(e) {
    e.preventDefault();
    const trackpad = Math.abs(e.deltaY) < this.renderer.rowHeight && e.deltaMode === 0;
    this.scroller.wheel(e.deltaX, e.deltaY, trackpad);
  }

  _handleMouseDown(e) {
    const { x, y } = this._eventPoint(e);
    const hit = this.renderer.hitTest(x, y);
    if (hit.region === 'vscroll') {
      this.renderer.draggingV = true;
      this.scroller.beginThumbDrag('v', e.clientY);
      return;
    }
    if (hit.region === 'hscroll') {
      this.renderer.draggingH = true;
      this.scroller.beginThumbDrag('h', e.clientX);
      return;
    }
    if (hit.region === 'body' && hit.row >= 0 && hit.col >= 0) {
      // any mousedown commits the open editor first (single-slot rule)
      if (this.editorSurface.active) this.editorSurface.commit();
      if (e.shiftKey && this._selection) {
        this.setSelection({
          type: 'range',
          r1: this._selection.row, c1: this._selection.col,
          r2: hit.row, c2: hit.col,
        }, { scroll: false });
      } else {
        this.setSelection({ type: 'single', row: hit.row, col: hit.col }, { scroll: false });
      }
      if (this.opts.rowSelection && this.opts.rowSelection !== 'none') {
        if (e.ctrlKey || e.metaKey) {
          if (this._selectedRows.has(hit.row)) this._selectedRows.delete(hit.row);
          else this._selectedRows.add(hit.row);
        } else if (e.shiftKey && this._lastRowSelect !== undefined) {
          const [a, b] = [this._lastRowSelect, hit.row].sort((p, q) => p - q);
          for (let i = a; i <= b; i++) this._selectedRows.add(i);
        } else {
          if (this.opts.rowSelection === 'single') this._selectedRows.clear();
          this._selectedRows.add(hit.row);
        }
        this._lastRowSelect = hit.row;
        this.renderer.selectedRows = this._selectedRows;
        this.emit('rowSelect', this.getSelectedRows());
        this.opts.onRowSelect?.(this.getSelectedRows());
        this.repaint();
      }
      this.emit('cellClick', hit.row, this._getRowWithEdits(hit.row),
        this._columns[hit.col]?.field);
      this.opts.onCellClick?.(hit.row, this._getRowWithEdits(hit.row),
        this._columns[hit.col]?.field);
    }
  }

  _handleMouseMove(e) {
    const { x, y } = this._eventPoint(e);
    const hit = this.renderer.hitTest(x, y);
    if (hit.region === 'body' && hit.row >= 0) {
      if (this.renderer.hoverRow !== hit.row) {
        this.renderer.hoverRow = hit.row;
        this.repaint();
      }
    } else if (this.renderer.hoverRow !== -1) {
      this.renderer.hoverRow = -1;
      this.repaint();
    }
  }

  _handleWindowMouseMove(e) {
    if (this.renderer.draggingV) this.scroller.updateThumbDrag(e.clientY);
    else if (this.renderer.draggingH) this.scroller.updateThumbDrag(e.clientX);
  }

  _handleWindowMouseUp() {
    this.renderer.draggingV = false;
    this.renderer.draggingH = false;
    this.scroller.endThumbDrag();
  }

  _handleDblClick(e) {
    const { x, y } = this._eventPoint(e);
    const hit = this.renderer.hitTest(x, y);
    if (hit.region === 'body' && hit.row >= 0 && hit.col >= 0) {
      this.emit('cellDoubleClick', hit.row, this._getRowWithEdits(hit.row),
        this._columns[hit.col]?.field);
      this.opts.onCellDoubleClick?.(hit.row, this._getRowWithEdits(hit.row),
        this._columns[hit.col]?.field);
      this.startEditing(hit.row, hit.col);
    }
  }

  _handleKeyDown(e) {
    if (this.editorSurface.active) return; // editor owns keys while open
    const sel = this._selection;
    const keyMap = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    };
    if (keyMap[e.key] && sel) {
      e.preventDefault();
      this.moveSelection(...keyMap[e.key]);
    } else if (e.key === 'Enter' && sel) {
      e.preventDefault();
      this.startEditing(sel.row, sel.col);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && sel
      && this.opts.keyboardShortcuts?.delete !== false) {
      e.preventDefault();
      this.applyEdit(sel.row, this._columns[sel.col].field, '');
    }
  }

  // =========================================================================
  // Diagnostics used by the theme-switch tests
  // =========================================================================

  get diagnostic() {
    return {
      themeVersion: this._themeVersion,
      frameCount: this._frameCount,
      rafPending: this._rafPending,
      canvasCount: this.wrapper.querySelectorAll('canvas').length,
      scratchBufferCount: this.renderer.scratchBufferCount,
      overlayCount: this._overlays.size,
      listenerCount: this._listeners.length,
      cachedChunks: this.dataManager.cachedChunkCount,
      inFlightFetches: this.dataManager.inFlightCount,
      scrollTop: this.renderer.scrollTop,
      scrollLeft: this.renderer.scrollLeft,
      editing: this.editorSurface.editingCell,
      selectedRows: this.getSelectedRows(),
      editedRows: this.getEditedRowCount(),
      totalRows: this._totalRows,
    };
  }

  // =========================================================================
  // Teardown — removes every listener/element/observer this grid created
  // =========================================================================

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.scroller.dispose();
    this.editorSurface.stop();
    if (this._rafPending) {
      // the scheduled callback checks _destroyed and no-ops; nothing new is drawn
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    for (const { target, type, fn, options } of this._listeners) {
      target.removeEventListener(type, fn, options);
    }
    this._listeners = [];
    for (const overlay of [...this._overlays]) this._closeOverlay(overlay);
    this.removeAllListeners();
    this.dataManager.clear();
    try { this.wrapper.remove(); } catch { /* ignore */ }
    releaseGridStyles(document);
  }
}

export {
  DEFAULT_THEME,
  CellRenderers,
  BuiltinRenderers,
  CellEditors,
  GRID_CLASSES,
  registerCellRenderer,
  registerCellEditor,
  getRegisteredRenderer,
  getRegisteredEditor,
};
