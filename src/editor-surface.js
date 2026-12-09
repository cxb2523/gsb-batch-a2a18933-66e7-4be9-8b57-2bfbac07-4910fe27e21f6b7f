// ---------------------------------------------------------------------------
// EditorSurface: the ONE place real DOM is mounted.
//
// Invariants required by the theme-switch contract:
//   * Exactly one edit session exists at a time (`_current` is a single slot).
//   * Editor chrome is styled only through --jhg-* custom properties, which
//     the grid re-pushes in setTheme. An open editor therefore repaints in
//     the new colours with no remount, no lost focus and no lost text.
//   * Every element created here is removed in dispose()/stop(); the shared
//     anchor loop subscription is disposed too. setTheme never creates an
//     editor and never adds a listener, so repeated toggles cannot grow DOM,
//     listeners or buffers.
// ---------------------------------------------------------------------------

import { GRID_CLASSES, registerPopupAnchor } from './styles.js';
import { applyThemeCssVars } from './theme.js';

export class EditorSurface {
  constructor(grid) {
    this.grid = grid;
    this._current = null; // { el, popup, disposeAnchor, commit, cancel, row, col, field }
    // Body-level fixed popups sit OUTSIDE the wrapper, so wrapper-scoped
    // --jhg-* variables cannot reach them. They are tracked here and carry
    // the variables directly, re-pushed on every setTheme.
    this._bodyPopups = new Set();
  }

  /** Re-push theme variables onto every open body-level popup. */
  restylePopups() {
    for (const popup of this._bodyPopups) {
      if (popup.isConnected) applyThemeCssVars(this.grid.theme, popup);
      else this._bodyPopups.delete(popup);
    }
  }

  get active() { return this._current !== null; }
  get editingCell() {
    return this._current ? { row: this._current.row, col: this._current.col, field: this._current.field } : null;
  }

  /**
   * Build the editing context handed to built-in and custom editors.
   * cellBox() mounts inside the grid wrapper (moves with scroll via the
   * anchor loop); popup() mounts a fixed panel on <body>.
   */
  buildContext({ row, col, field, rowData, x, y, colW, rowH, initialValue }) {
    const grid = this.grid;
    const self = this;                 // stable reference for the closures below
    const wrapper = grid.wrapper;
    const doc = wrapper.ownerDocument;

    const kbProxy = doc.createElement('input');
    kbProxy.className = 'jhg-sr-only';
    kbProxy.setAttribute('aria-hidden', 'true');
    wrapper.appendChild(kbProxy);

    const ctx = {
      row, col, field, rowData, x, y, colW, rowH, wrapper, kbProxy,
      theme: grid.theme,
      i18n: grid.i18n,
      columnLabel: grid.columnLabel(field),
      initialValue: initialValue ?? '',

      commit: () => this.commit(),
      cancel: () => this.cancel(),
      insertLineBreak: () => {},
      moveSel: (dr, dc) => grid.moveSelection(dr, dc),
      focusWrapper: () => wrapper.focus(),

      cellBox(opts = {}) {
        const el = opts.el || doc.createElement('div');
        if (!opts.el) {
          // The wrapper gets its own class; only the inner input is the
          // `.jhg-editor`, so "one editor" always means one matching element.
          el.className = 'jhg-editor-box';
          const input = doc.createElement('input');
          input.type = 'text';
          input.className = GRID_CLASSES.editor;
          input.value = ctx.initialValue;
          input.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:none;';
          el.appendChild(input);
        }
        el.style.position = 'absolute';
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        el.style.minWidth = colW + 'px';
        el.style.minHeight = rowH + 'px';
        wrapper.appendChild(el);
        self._anchorCellBox(el, x, y);
        return el;
      },

      popup(opts2 = {}) {
        const popup = doc.createElement('div');
        // jhg-root gives the shared stylesheet's variable scope; the vars are
        // set inline directly because this node is outside the grid wrapper.
        popup.className = `${GRID_CLASSES.root} ${GRID_CLASSES.overlay} ${GRID_CLASSES.panel}`;
        popup.setAttribute('role', opts2.role || 'dialog');
        if (opts2.ariaLabel) popup.setAttribute('aria-label',
          typeof opts2.ariaLabel === 'string' ? opts2.ariaLabel : ctx.columnLabel);
        applyThemeCssVars(grid.theme, popup);
        doc.body.appendChild(popup);
        self._bodyPopups.add(popup);
        self._anchorPopup(popup, { x, y, colW, rowH }, opts2);
        if (self._current) self._current.popup = popup;
        return popup;
      },

      done(handlers) {
        const cur = self._current;
        if (!cur) return null;
        cur.valueFn = typeof handlers.value === 'function' ? handlers.value : () => handlers.value;
        cur.outside = handlers.outside || 'commit';
        cur.keys = handlers.keys || {};
        cur.onCommit = handlers.onCommit;
        cur.onCancel = handlers.onCancel;
        return {
          get value() { return cur.valueFn ? cur.valueFn() : ''; },
          remove: () => this.stop(),
          commit: () => this.commit(),
          cancel: () => this.cancel(),
        };
      },
    };

    // register the slot before any editor DOM is built
    this._current = {
      el: null, popup: null, disposeAnchor: null, disposeProxy: () => kbProxy.remove(),
      commit: null, cancel: null, row, col, field, ctx,
      valueFn: () => initialValue ?? '',
    };

    return ctx;
  }

  _anchorCellBox(el, baseX, baseY) {
    const grid = this.grid;
    const cur = this._current;
    const measure = () => {
      const rect = grid.wrapper.getBoundingClientRect();
      const cellRect = grid.getCellScreenRect(cur.row, cur.col);
      return { rect, cellRect };
    };
    const apply = ({ cellRect }) => {
      const wrapRect = grid.wrapper.getBoundingClientRect();
      el.style.left = (cellRect.left - wrapRect.left) + 'px';
      el.style.top = (cellRect.top - wrapRect.top) + 'px';
      el.style.minWidth = cellRect.width + 'px';
      el.style.minHeight = cellRect.height + 'px';
    };
    cur.disposeAnchor = registerPopupAnchor(grid.wrapper.ownerDocument, measure, apply);
    apply(measure());
    cur.el = el;
  }

  _anchorPopup(popup, box, opts) {
    const grid = this.grid;
    const cur = this._current;
    const measure = () => grid.getCellScreenRect(cur.row, cur.col);
    const apply = (rect) => {
      const doc = grid.wrapper.ownerDocument;
      const vw = doc.defaultView.innerWidth;
      const vh = doc.defaultView.innerHeight;
      let left = rect.left;
      let top = opts.placement === 'above' ? rect.top - popup.offsetHeight - 4
        : rect.bottom + 4;
      const width = opts.minWidth === 'cell' ? Math.max(rect.width, popup.offsetWidth)
        : typeof opts.minWidth === 'number' ? opts.minWidth : popup.offsetWidth;
      if (opts.align === 'right') left = rect.right - width;
      if (opts.align === 'stretch') {
        left = rect.left;
        popup.style.minWidth = rect.width + 'px';
      }
      left = Math.max(8, Math.min(left, vw - width - 8));
      if (top + popup.offsetHeight > vh - 8 && opts.flip !== false) {
        top = rect.top - popup.offsetHeight - 4;
      }
      top = Math.max(8, top);
      popup.style.left = left + 'px';
      popup.style.top = top + 'px';
      if (opts.maxHeight) popup.style.maxHeight = opts.maxHeight + 'px';
    };
    const dispose = registerPopupAnchor(grid.wrapper.ownerDocument, measure, apply);
    const prev = cur.disposeAnchor;
    cur.disposeAnchor = () => { prev && prev(); dispose(); };
    apply(measure());
  }

  commit() {
    const cur = this._current;
    if (!cur) return;
    const value = cur.valueFn ? cur.valueFn() : '';
    const { row, field } = cur;
    this.stop();
    this.grid.applyEdit(row, field, value);
  }

  cancel() {
    const cur = this._current;
    if (!cur) return;
    this.stop(true);
  }

  /** Tear down the single slot. Safe to call repeatedly. */
  stop(cancelled) {
    const cur = this._current;
    if (!cur) return;
    try { cur.disposeAnchor && cur.disposeAnchor(); } catch { /* already gone */ }
    if (cur.popup) {
      this._bodyPopups.delete(cur.popup);
      try { cur.popup.remove(); } catch { /* ignore */ }
    }
    try { cur.el && cur.el.remove(); } catch { /* ignore */ }
    try { cur.disposeProxy && cur.disposeProxy(); } catch { /* ignore */ }
    this._current = null;
    if (cancelled && cur.onCancel) { try { cur.onCancel(); } catch { /* ignore */ } }
    if (!cancelled && cur.onCommit) { try { cur.onCommit(); } catch { /* ignore */ } }
  }
}
