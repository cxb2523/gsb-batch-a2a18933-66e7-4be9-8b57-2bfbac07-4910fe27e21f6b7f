// ---------------------------------------------------------------------------
// Renderer: all canvas drawing.
//
// Theme-safety contract:
//   * The theme object is passed by reference and READ on every draw call.
//     Nothing caches a colour, bakes a background into an offscreen buffer,
//     or keeps a font string past the frame it was used in.
//   * The single offscreen canvas is geometry-only scratch space (it is
//     cleared and repainted each frame), never a colour cache. Its count does
//     not grow with setTheme calls — it is created once, lazily.
//   * Each frame snapshots the theme reference once (`const t = this.theme`)
//     so every region in the frame uses the same colours even if setTheme is
//     called mid-frame. A switch between frames therefore can never mix old
//     and new colours.
// ---------------------------------------------------------------------------

export class Renderer {
  constructor(canvas, opts) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;
    this.theme = opts.theme;                 // live reference, merged in place
    this.rowHeight = opts.rowHeight || 28;
    this.headerHeight = opts.headerHeight || 30;
    this.scrollbarSize = opts.scrollbarSize || 12;
    this.rowNumberWidth = opts.showRowNumbers === false ? 0 : (opts.rowNumberWidth || 50);

    // layout state (geometry only — colours never live here)
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.maxScrollTop = 0;
    this.maxScrollLeft = 0;
    this.viewW = 0;                          // CSS px
    this.viewH = 0;
    this.dpr = 1;
    this.columns = [];                       // [{field,label,width,align,def}]
    this.frozenLeft = 0;
    this.frozenRight = 0;
    this.totalRows = 0;
    this.pinnedTop = [];
    this.pinnedBottom = [];

    // interaction state the draw needs
    this.hoverRow = -1;
    this.selection = null;                   // {type,row,col} | {type:'range',...}
    this.selectedRows = new Set();
    this.rowStateFn = null;                  // (i) => 'added'|'updated'|'deleted'|'unchanged'
    this.highlighter = null;
    this.cellBackground = null;
    this.decorator = null;
    this.getRow = () => null;                // wired by the grid
    this.getEditTint = null;                 // (row,field) => string|undefined
    this.editableCheck = null;               // (row,field,rowData) => boolean

    // one lazily-created scratch buffer; never duplicated on theme change
    this._scratch = null;

    // scrollbar interaction
    this.draggingV = false;
    this.draggingH = false;
    this._dragStart = null;

    this._frameTheme = null;                 // reference held for one frame
  }

  // ---- sizing -------------------------------------------------------------

  resize(cssW, cssH, dpr) {
    this.dpr = dpr || 1;
    this.viewW = Math.max(0, Math.round(cssW));
    this.viewH = Math.max(0, Math.round(cssH));
    const w = Math.round(this.viewW * this.dpr);
    const h = Math.round(this.viewH * this.dpr);
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.canvas.style.width = this.viewW + 'px';
    this.canvas.style.height = this.viewH + 'px';
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.clampScroll();
  }

  setColumns(columns, frozenLeft, frozenRight) {
    this.columns = columns;
    this.frozenLeft = frozenLeft || 0;
    this.frozenRight = frozenRight || 0;
    this.recomputeMaxScroll();
  }

  setTotalRows(n) {
    this.totalRows = Math.max(0, n | 0);
    this.recomputeMaxScroll();
  }

  setPinned(top, bottom) {
    this.pinnedTop = top || [];
    this.pinnedBottom = bottom || [];
  }

  recomputeMaxScroll() {
    const bodyH = this.viewH - this.headerHeight - this.pinnedBottom.length * this.rowHeight;
    const contentH = this.totalRows * this.rowHeight + this.pinnedTop.length * this.rowHeight;
    this.maxScrollTop = Math.max(0, contentH - bodyH);
    const colsW = this.columns.reduce((s, c) => s + c.width, 0) + this.rowNumberWidth;
    this.maxScrollLeft = Math.max(0, colsW - this.viewW + this.scrollbarSize);
    this.clampScroll();
  }

  clampScroll() {
    this.scrollTop = Math.min(Math.max(0, this.scrollTop), this.maxScrollTop);
    this.scrollLeft = Math.min(Math.max(0, this.scrollLeft), this.maxScrollLeft);
  }

  setScroll(top, left) {
    if (top !== undefined && Number.isFinite(top)) this.scrollTop = top;
    if (left !== undefined && Number.isFinite(left)) this.scrollLeft = left;
    this.clampScroll();
  }

  // ---- geometry helpers ---------------------------------------------------

  get bodyTop() { return this.headerHeight; }
  get bodyHeight() {
    return this.viewH - this.headerHeight
      - this.pinnedBottom.length * this.rowHeight
      - (this.maxScrollTop > 0 ? this.scrollbarSize : 0);
  }
  get bodyLeft() { return 0; }

  /** Absolute x of column i across the full (unscrolled) column strip. */
  colX(i) {
    let x = this.rowNumberWidth;
    for (let k = 0; k < i; k++) x += this.columns[k].width;
    return x;
  }

  /** Column under an absolute-strip x, or -1. */
  colAtX(absX) {
    if (absX < this.rowNumberWidth) return -1;
    let x = this.rowNumberWidth;
    for (let i = 0; i < this.columns.length; i++) {
      if (absX < x + this.columns[i].width) return i;
      x += this.columns[i].width;
    }
    return -1;
  }

  /** First visible data row index and the pixel offset of its top. */
  visibleRowRange() {
    const start = Math.floor(this.scrollTop / this.rowHeight);
    const end = Math.min(
      this.totalRows - 1,
      Math.ceil((this.scrollTop + this.bodyHeight) / this.rowHeight)
    );
    return { start: Math.max(0, start), end: Math.max(-1, end) };
  }

  rowY(rowIndex) {
    return this.headerHeight + this.pinnedTop.length * this.rowHeight
      + rowIndex * this.rowHeight - this.scrollTop;
  }

  /** Hit test: returns region info for a pointer at CSS coords. */
  hitTest(x, y) {
    const inHeader = y >= 0 && y < this.headerHeight;
    const inVScroll = this.maxScrollTop > 0
      && x >= this.viewW - this.scrollbarSize && y >= this.headerHeight;
    const inHScroll = this.maxScrollLeft > 0
      && y >= this.viewH - this.scrollbarSize && x < this.viewW - (this.maxScrollTop > 0 ? this.scrollbarSize : 0);
    if (inVScroll) return { region: 'vscroll' };
    if (inHScroll) return { region: 'hscroll' };
    if (inHeader) {
      const absX = x + this.scrollLeft;
      return { region: 'header', col: this.colAtX(absX), absX };
    }
    if (y < this.headerHeight) return { region: 'none' };
    // body (pinned bands handled by the grid via rowIndex semantics)
    const row = Math.floor((y - this.headerHeight - this.pinnedTop.length * this.rowHeight
      + this.scrollTop) / this.rowHeight);
    const absX = x + this.scrollLeft;
    return {
      region: 'body',
      row: Number.isInteger(row) && row >= 0 && row < this.totalRows ? row : -1,
      col: this.colAtX(absX),
      absX,
    };
  }

  // ---- scratch buffer (bounded: exactly one, never colour-keyed) ----------

  _getScratch(w, h) {
    if (!this._scratch) this._scratch = this.canvas.ownerDocument.createElement('canvas');
    if (this._scratch.width < w) this._scratch.width = w;
    if (this._scratch.height < h) this._scratch.height = h;
    return this._scratch;
  }

  get scratchBufferCount() { return this._scratch ? 1 : 0; }

  // ---- main draw ----------------------------------------------------------

  draw() {
    const t = this.theme;                 // frame-wide snapshot reference
    this._frameTheme = t;
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.viewW, this.viewH);

    // whole-widget background so rounded corners clip cleanly
    ctx.fillStyle = t.rowEven;
    ctx.fillRect(0, 0, this.viewW, this.viewH);

    this._drawBody(ctx, t);
    this._drawFrozenBands(ctx, t);
    this._drawPinnedRows(ctx, t);
    this._drawHeader(ctx, t);
    this._drawFrozenSeparators(ctx, t);
    this._drawScrollbars(ctx, t);
    this._drawSelection(ctx, t);

    ctx.restore();
    this._frameTheme = null;
  }

  _rowBg(rowIndex, t) {
    return rowIndex % 2 === 0 ? t.rowEven : t.rowOdd;
  }

  _drawBody(ctx, t) {
    const { start, end } = this.visibleRowRange();
    const bodyX = 0;
    const bodyW = this.viewW;
    const clipTop = this.headerHeight + this.pinnedTop.length * this.rowHeight;
    const clipH = this.bodyHeight;

    ctx.save();
    ctx.beginPath();
    ctx.rect(bodyX, clipTop, bodyW, clipH);
    ctx.clip();

    for (let r = start; r <= end; r++) {
      const y = this.rowY(r);
      if (y > clipTop + clipH || y + this.rowHeight < clipTop) continue;
      this._drawRow(ctx, t, r, y, this.scrollLeft, true);
    }

    // skeleton bars for rows whose chunk has not arrived
    this._drawSkeletons(ctx, t, start, end, clipTop, clipH);
    ctx.restore();
  }

  _drawRow(ctx, t, rowIndex, y, xOffset, scrollable) {
    const rowData = this.getRow(rowIndex);
    // base stripe
    ctx.fillStyle = this._rowBg(rowIndex, t);
    ctx.fillRect(0, y, this.viewW, this.rowHeight);

    // row-level washes: highlight, selection, deleted mark, rowHighlighter
    if (this.selectedRows.has(rowIndex)) {
      ctx.fillStyle = t.selRowBg;
      ctx.fillRect(0, y, this.viewW, this.rowHeight);
    }
    if (this.hoverRow === rowIndex && t.hoverRowBg) {
      ctx.fillStyle = t.hoverRowBg;
      ctx.fillRect(0, y, this.viewW, this.rowHeight);
    }
    const state = this.rowStateFn ? this.rowStateFn(rowIndex) : 'unchanged';
    if (state === 'deleted') {
      ctx.fillStyle = t.deletedRowFill;
      ctx.fillRect(0, y, this.viewW, this.rowHeight);
    }
    if (this.highlighter && rowData) {
      try {
        const hi = this.highlighter(rowData, rowIndex);
        if (hi) { ctx.fillStyle = hi; ctx.fillRect(0, y, this.viewW, this.rowHeight); }
      } catch { /* host callback errors must not break the frame */ }
    }

    // row-number gutter
    if (this.rowNumberWidth > 0) {
      ctx.fillStyle = t.headerBg;
      ctx.fillRect(0, y, this.rowNumberWidth, this.rowHeight);
      ctx.strokeStyle = t.cellBorder;
      ctx.beginPath();
      ctx.moveTo(this.rowNumberWidth + 0.5, y);
      ctx.lineTo(this.rowNumberWidth + 0.5, y + this.rowHeight);
      ctx.stroke();
      ctx.fillStyle = t.headerText;
      ctx.font = `${t.fontSize}px ${t.fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(rowIndex + 1), this.rowNumberWidth / 2, y + this.rowHeight / 2);
    }

    // cells
    for (let i = 0; i < this.columns.length; i++) {
      const col = this.columns[i];
      const x = this.colX(i) - xOffset;
      if (x + col.width < 0 || x > this.viewW) continue;
      this._drawCell(ctx, t, rowIndex, i, col, x, y, rowData, state);
    }

    // bottom gridline
    ctx.strokeStyle = t.cellBorder;
    ctx.beginPath();
    ctx.moveTo(0, y + this.rowHeight - 0.5);
    ctx.lineTo(this.viewW, y + this.rowHeight - 0.5);
    ctx.stroke();

    if (state === 'deleted') {
      ctx.strokeStyle = t.deletedRowStrike;
      ctx.beginPath();
      ctx.moveTo(this.rowNumberWidth, y + this.rowHeight / 2);
      ctx.lineTo(this.viewW, y + this.rowHeight / 2);
      ctx.stroke();
    }
  }

  _drawCell(ctx, t, rowIndex, colIndex, col, x, y, rowData, state) {
    const field = col.field;

    // per-cell backgrounds: editable/readonly tint, edited tint, cellBackground
    if (this.editableCheck && rowData) {
      let editable = true;
      try { editable = this.editableCheck(rowData, rowIndex, field); } catch { editable = false; }
      if (!editable && t.readonlyCellBg) {
        ctx.fillStyle = t.readonlyCellBg;
        ctx.fillRect(x, y, col.width, this.rowHeight);
      } else if (editable && t.editableCellBg) {
        ctx.fillStyle = t.editableCellBg;
        ctx.fillRect(x, y, col.width, this.rowHeight);
      }
    }
    if (this.getEditTint) {
      const tint = this.getEditTint(rowIndex, field);
      if (tint) { ctx.fillStyle = tint; ctx.fillRect(x, y, col.width, this.rowHeight); }
      else if (state === 'updated' && t.editedCellBg) {
        ctx.fillStyle = t.editedCellBg;
        ctx.fillRect(x, y, col.width, this.rowHeight);
      }
    }
    if (this.cellBackground && rowData) {
      try {
        const bg = this.cellBackground(rowData, rowIndex, field, colIndex);
        if (bg) { ctx.fillStyle = bg; ctx.fillRect(x, y, col.width, this.rowHeight); }
      } catch { /* ignore */ }
    }

    // cell border (right edge)
    ctx.strokeStyle = t.cellBorder;
    ctx.beginPath();
    ctx.moveTo(x + col.width - 0.5, y);
    ctx.lineTo(x + col.width - 0.5, y + this.rowHeight);
    ctx.stroke();

    // content
    if (rowData) {
      const value = rowData[field];
      const def = col.def || {};
      const align = def.align || 'left';
      ctx.font = `${t.fontSize}px ${t.fontFamily}`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = align === 'right' ? 'right' : align === 'center' ? 'center' : 'left';
      ctx.fillStyle = state === 'deleted' ? t.deletedRowStrike : t.cellText;

      if (typeof def.renderer === 'function') {
        try {
          def.renderer(ctx, this._rendererArgs(t, rowIndex, colIndex, col, x, y, value, rowData));
        } catch { /* bad renderer falls back to plain text */ this._drawCellText(ctx, t, value, col, x, y, align); }
      } else if (def.type === 'checkbox') {
        this._drawCheckbox(ctx, t, x, y, col, value);
      } else {
        this._drawCellText(ctx, t, value, col, x, y, align);
      }

      if (this.decorator) {
        try {
          this.decorator(ctx, {
            x, y, w: col.width, h: this.rowHeight, value, rowData,
            rowIndex, colIndex, field, theme: t, padding: t.cellPadding,
          });
        } catch { /* ignore */ }
      }
    } else {
      // loading placeholder text colour comes from the live theme too
      ctx.font = `${t.fontSize}px ${t.fontFamily}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = t.loadingText;
      ctx.fillText('…', x + t.cellPadding, y + this.rowHeight / 2, col.width - 2 * t.cellPadding);
    }
  }

  _drawCellText(ctx, t, value, col, x, y, align) {
    if (value === null || value === undefined) return;
    const text = String(value);
    const pad = t.cellPadding;
    const tx = align === 'right' ? x + col.width - pad
      : align === 'center' ? x + col.width / 2
      : x + pad;
    ctx.fillText(text, tx, y + this.rowHeight / 2, col.width - 2 * pad);
  }

  _drawCheckbox(ctx, t, x, y, col, value) {
    const size = 14;
    const cx = x + col.width / 2;
    const cy = y + this.rowHeight / 2;
    ctx.strokeStyle = t.selectionColor;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(cx - size / 2, cy - size / 2, size, size);
    if (value === true || value === 'true' || value === 1 || value === '1') {
      ctx.fillStyle = t.selectionColor;
      ctx.beginPath();
      ctx.moveTo(cx - 4, cy);
      ctx.lineTo(cx - 1, cy + 4);
      ctx.lineTo(cx + 5, cy - 4);
      ctx.lineWidth = 2;
      ctx.strokeStyle = t.selectionColor;
      ctx.stroke();
    }
    ctx.lineWidth = 1;
  }

  _rendererArgs(t, rowIndex, colIndex, col, x, y, value, rowData) {
    const self = this;
    return {
      x, y, w: col.width, h: this.rowHeight, value, rowData,
      rowIndex, colIndex, field: col.field, theme: t, padding: t.cellPadding,
      text(str, opts = {}) {
        const ctx2 = self.ctx;
        ctx2.save();
        ctx2.fillStyle = opts.color || t.cellText;
        ctx2.font = opts.font
          || `${opts.bold ? 'bold ' : ''}${opts.size || t.fontSize}px ${t.fontFamily}`;
        const align = opts.align || col.def?.align || 'left';
        ctx2.textAlign = align;
        ctx2.textBaseline = 'middle';
        const tx = align === 'right' ? x + col.width - (opts.padding ?? t.cellPadding)
          : align === 'center' ? x + col.width / 2
          : x + (opts.padding ?? t.cellPadding);
        ctx2.fillText(String(str ?? ''), tx, y + self.rowHeight / 2, col.width - 2 * t.cellPadding);
        ctx2.restore();
      },
    };
  }

  _drawSkeletons(ctx, t, start, end, clipTop, clipH) {
    // Skeleton bars only for rows that have never loaded; cheap, and coloured
    // from the live theme so a switch mid-load restyles immediately.
    for (let r = start; r <= end; r++) {
      if (this.getRow(r) !== null) continue;
      const y = this.rowY(r);
      for (let i = 0; i < this.columns.length; i++) {
        const col = this.columns[i];
        const x = this.colX(i) - this.scrollLeft;
        if (x + col.width < 0 || x > this.viewW) continue;
        ctx.fillStyle = t.skeletonBar;
        const barH = Math.max(6, this.rowHeight - 14);
        ctx.fillRect(x + t.cellPadding, y + (this.rowHeight - barH) / 2,
          Math.max(12, col.width - 2 * t.cellPadding), barH);
      }
    }
  }

  _drawFrozenBands(ctx, t) {
    const drawBand = (colIndexes, xGetter, width) => {
      if (!colIndexes.length) return;
      const { start, end } = this.visibleRowRange();
      const clipTop = this.headerHeight + this.pinnedTop.length * this.rowHeight;
      const clipH = this.bodyHeight;
      ctx.save();
      ctx.beginPath();
      ctx.rect(xGetter(), clipTop, width, clipH);
      ctx.clip();
      for (let r = start; r <= end; r++) {
        const y = this.rowY(r);
        const rowData = this.getRow(r);
        ctx.fillStyle = this._rowBg(r, t);
        ctx.fillRect(xGetter(), y, width, this.rowHeight);
        if (this.selectedRows.has(r)) {
          ctx.fillStyle = t.selRowBg;
          ctx.fillRect(xGetter(), y, width, this.rowHeight);
        }
        for (const i of colIndexes) {
          const col = this.columns[i];
          const x = xGetter() + (this._frozenOffset(i, colIndexes));
          this._drawCell(ctx, t, r, i, col, x, y, rowData,
            this.rowStateFn ? this.rowStateFn(r) : 'unchanged');
        }
        ctx.strokeStyle = t.cellBorder;
        ctx.beginPath();
        ctx.moveTo(xGetter(), y + this.rowHeight - 0.5);
        ctx.lineTo(xGetter() + width, y + this.rowHeight - 0.5);
        ctx.stroke();
      }
      ctx.restore();
    };

    const left = this._leftIndexes();
    const leftW = left.reduce((s, i) => s + this.columns[i].width, 0) + this.rowNumberWidth;
    drawBand(left, () => 0, leftW);

    const right = this._rightIndexes();
    const rightW = right.reduce((s, i) => s + this.columns[i].width, 0);
    drawBand(right, () => this.viewW - rightW - (this.maxScrollTop > 0 ? this.scrollbarSize : 0), rightW);
  }

  _leftIndexes() {
    const n = Math.min(this.frozenLeft, this.columns.length);
    return Array.from({ length: n }, (_, i) => i);
  }

  _rightIndexes() {
    const n = Math.min(this.frozenRight, this.columns.length);
    const start = this.columns.length - n;
    return Array.from({ length: n }, (_, k) => start + k);
  }

  _frozenOffset(colIndex, bandIndexes) {
    let off = bandIndexes[0] === 0 ? this.rowNumberWidth : 0;
    for (const i of bandIndexes) {
      if (i === colIndex) return off;
      off += this.columns[i].width;
    }
    return off;
  }

  _drawFrozenSeparators(ctx, t) {
    const left = this._leftIndexes();
    if (left.length) {
      const x = left.reduce((s, i) => s + this.columns[i].width, 0) + this.rowNumberWidth;
      ctx.strokeStyle = t.frozenBorder;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, this.headerHeight);
      ctx.lineTo(x + 0.5, this.viewH - (this.maxScrollTop > 0 ? this.scrollbarSize : 0));
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    const right = this._rightIndexes();
    if (right.length) {
      const w = right.reduce((s, i) => s + this.columns[i].width, 0);
      const x = this.viewW - w - (this.maxScrollTop > 0 ? this.scrollbarSize : 0);
      ctx.strokeStyle = t.frozenBorder;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x - 0.5, this.headerHeight);
      ctx.lineTo(x - 0.5, this.viewH - (this.maxScrollTop > 0 ? this.scrollbarSize : 0));
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  _drawPinnedRows(ctx, t) {
    const drawBandRows = (rows, top) => {
      for (let p = 0; p < rows.length; p++) {
        const y = top + p * this.rowHeight;
        const rowData = rows[p];
        ctx.fillStyle = t.headerBg;
        ctx.fillRect(0, y, this.viewW, this.rowHeight);
        for (let i = 0; i < this.columns.length; i++) {
          const col = this.columns[i];
          const x = this.colX(i) - this.scrollLeft;
          if (x + col.width < 0 || x > this.viewW) continue;
          ctx.strokeStyle = t.cellBorder;
          ctx.beginPath();
          ctx.moveTo(x + col.width - 0.5, y);
          ctx.lineTo(x + col.width - 0.5, y + this.rowHeight);
          ctx.stroke();
          ctx.font = `${t.fontSize}px ${t.fontFamily}`;
          ctx.textAlign = col.def?.align || 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = t.headerText;
          const val = rowData?.[col.field];
          if (val !== undefined && val !== null) {
            ctx.fillText(String(val), x + t.cellPadding, y + this.rowHeight / 2,
              col.width - 2 * t.cellPadding);
          }
        }
        ctx.strokeStyle = t.cellBorder;
        ctx.beginPath();
        ctx.moveTo(0, y + this.rowHeight - 0.5);
        ctx.lineTo(this.viewW, y + this.rowHeight - 0.5);
        ctx.stroke();
      }
    };
    if (this.pinnedTop.length) drawBandRows(this.pinnedTop, this.headerHeight);
    if (this.pinnedBottom.length) {
      const top = this.viewH - this.pinnedBottom.length * this.rowHeight
        - (this.maxScrollTop > 0 ? this.scrollbarSize : 0);
      drawBandRows(this.pinnedBottom, top);
    }
  }

  _drawHeader(ctx, t) {
    const h = this.headerHeight;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, this.viewW, h);
    ctx.clip();

    ctx.fillStyle = t.headerBg;
    ctx.fillRect(0, 0, this.viewW, h);

    // gutter corner
    if (this.rowNumberWidth > 0) {
      ctx.fillStyle = t.headerBg;
      ctx.fillRect(0, 0, this.rowNumberWidth, h);
      ctx.strokeStyle = t.headerBorder;
      ctx.beginPath();
      ctx.moveTo(this.rowNumberWidth + 0.5, 0);
      ctx.lineTo(this.rowNumberWidth + 0.5, h);
      ctx.stroke();
    }

    for (let i = 0; i < this.columns.length; i++) {
      const col = this.columns[i];
      const x = this.colX(i) - this.scrollLeft;
      if (x + col.width < 0 || x > this.viewW) continue;
      ctx.strokeStyle = t.headerBorder;
      ctx.beginPath();
      ctx.moveTo(x + col.width - 0.5, 0);
      ctx.lineTo(x + col.width - 0.5, h);
      ctx.stroke();

      const align = col.def?.headerAlign || col.def?.align || 'left';
      ctx.font = `${t.headerFontSize}px ${t.fontFamily}`;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = t.headerText;
      const tx = align === 'right' ? x + col.width - t.cellPadding
        : align === 'center' ? x + col.width / 2
        : x + t.cellPadding;
      ctx.fillText(col.label || col.field, tx, h / 2, col.width - 2 * t.cellPadding);
    }

    // bottom border of the header strip
    ctx.strokeStyle = t.headerBorder;
    ctx.beginPath();
    ctx.moveTo(0, h - 0.5);
    ctx.lineTo(this.viewW, h - 0.5);
    ctx.stroke();
    ctx.restore();
  }

  _drawScrollbars(ctx, t) {
    const size = this.scrollbarSize;
    // vertical
    if (this.maxScrollTop > 0) {
      const trackX = this.viewW - size;
      const trackY = this.headerHeight;
      const trackH = this.viewH - this.headerHeight
        - (this.maxScrollLeft > 0 ? size : 0);
      ctx.fillStyle = t.scrollbarBg;
      ctx.fillRect(trackX, trackY, size, trackH);
      const total = this.maxScrollTop + this.bodyHeight;
      const thumbH = Math.max(24, (this.bodyHeight / total) * trackH);
      const thumbY = trackY + (this.scrollTop / this.maxScrollTop) * (trackH - thumbH);
      this._roundRect(ctx, trackX + 2, thumbY, size - 4, thumbH, t.scrollbarRadius);
      ctx.fillStyle = t.scrollbarThumb;
      ctx.fill();
      // arrow glyphs
      ctx.fillStyle = t.scrollbarArrow;
      ctx.font = `${8}px ${t.fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
    }
    // horizontal
    if (this.maxScrollLeft > 0) {
      const trackY = this.viewH - size;
      const trackW = this.viewW - (this.maxScrollTop > 0 ? size : 0);
      ctx.fillStyle = t.scrollbarBg;
      ctx.fillRect(0, trackY, trackW, size);
      const total = this.maxScrollLeft + this.viewW;
      const thumbW = Math.max(24, (this.viewW / total) * trackW);
      const thumbX = (this.scrollLeft / this.maxScrollLeft) * (trackW - thumbW);
      this._roundRect(ctx, thumbX, trackY + 2, thumbW, size - 4, t.scrollbarRadius);
      ctx.fillStyle = t.scrollbarThumb;
      ctx.fill();
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  _drawSelection(ctx, t) {
    const sel = this.selection;
    if (!sel) return;
    const cells = sel.type === 'range'
      ? [[Math.min(sel.r1, sel.r2), Math.min(sel.c1, sel.c2)],
         [Math.max(sel.r1, sel.r2), Math.max(sel.c1, sel.c2)]]
      : [[sel.row, sel.col], [sel.row, sel.col]];
    const [r1, c1] = cells[0];
    const [r2, c2] = cells[1];

    // fill
    if (sel.type === 'range') {
      const x1 = this.colX(c1) - this.scrollLeft;
      const x2 = this.colX(c2) + this.columns[c2].width - this.scrollLeft;
      const y1 = this.rowY(r1);
      const y2 = this.rowY(r2) + this.rowHeight;
      ctx.fillStyle = t.selectionFill;
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
    }

    // border around the active cell
    const x = this.colX(c1) - this.scrollLeft;
    const y = this.rowY(r1);
    const w = sel.type === 'range'
      ? (this.colX(c2) + this.columns[c2].width) - this.colX(c1)
      : this.columns[c1].width;
    const hh = sel.type === 'range' ? (r2 - r1 + 1) * this.rowHeight : this.rowHeight;
    ctx.strokeStyle = t.selectionColor;
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, hh - 2);
    ctx.lineWidth = 1;
  }
}
