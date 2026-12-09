// ---------------------------------------------------------------------------
// Built-in cell editors. Every editor mounts through ctx.cellBox()/ctx.popup()
// and reads colours only from --jhg-* (via the shared stylesheet), so an open
// editor needs nothing when the theme changes: the grid re-pushes the
// variables and the browser restyles it in place.
// ---------------------------------------------------------------------------

import { GRID_CLASSES } from './styles.js';

function optionList(def, rowData) {
  const raw = typeof def.options === 'function' ? def.options(rowData) : (def.options || []);
  return raw.map((o) => (typeof o === 'string' ? { value: o, label: o } : {
    value: String(o.value), label: o.label ?? String(o.value),
  }));
}

export const CellEditors = {
  text(ctx) {
    const box = ctx.cellBox({ border: true, interactive: true });
    const input = box.querySelector('input') || box;
    input.value = ctx.initialValue;
    input.focus();
    input.select && input.select();

    const onKeyDown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ctx.commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); ctx.cancel(); }
      else if (e.key === 'Tab') { e.preventDefault(); ctx.commit(); ctx.moveSel(0, e.shiftKey ? -1 : 1); }
    };
    input.addEventListener('keydown', onKeyDown);

    return ctx.done({
      value: () => input.value,
      outside: 'commit',
      keys: { enter: 'commit', escape: 'cancel', tab: 'commit-and-move' },
    });
  },

  checkbox(ctx) {
    // Toggle immediately, no text input surface.
    const current = ctx.rowData ? ctx.rowData[ctx.field] : false;
    const next = !(current === true || current === 'true' || current === 1 || current === '1');
    queueMicrotask(() => ctx.commit && undefined);
    const handle = ctx.done({ value: () => String(next), outside: 'commit' });
    // commit on next tick so the click handler that opened us finishes first
    Promise.resolve().then(() => ctx.commit());
    return handle;
  },

  dropdown(ctx) {
    const doc = ctx.wrapper.ownerDocument;
    const box = ctx.cellBox({ border: true, interactive: true });
    const input = box.querySelector('input') || box;
    input.value = ctx.initialValue;
    input.focus();
    input.select && input.select();

    const popup = ctx.popup({ placement: 'below', align: 'stretch', minWidth: 'cell', flip: true });
    const list = optionList(ctx.columnDef || {}, ctx.rowData);
    for (const opt of list) {
      const item = doc.createElement('div');
      item.className = GRID_CLASSES.menuItem;
      item.textContent = opt.label;
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        input.value = opt.value;
        ctx.commit();
      });
      popup.appendChild(item);
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ctx.commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); ctx.cancel(); }
    });

    return ctx.done({ value: () => input.value, outside: 'commit' });
  },

  multiselect(ctx) {
    const doc = ctx.wrapper.ownerDocument;
    const box = ctx.cellBox({ border: true, interactive: true });
    const input = box.querySelector('input') || box;
    const chosen = new Set(
      Array.isArray(ctx.rowData?.[ctx.field]) ? ctx.rowData[ctx.field]
        : ctx.initialValue ? String(ctx.initialValue).split(',') : []
    );
    input.value = [...chosen].join(',');

    const popup = ctx.popup({ placement: 'below', align: 'stretch', minWidth: 'cell' });
    for (const opt of optionList(ctx.columnDef || {}, ctx.rowData)) {
      const item = doc.createElement('div');
      item.className = GRID_CLASSES.menuItem;
      item.textContent = opt.label;
      item.setAttribute('aria-pressed', chosen.has(opt.value) ? 'true' : 'false');
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (chosen.has(opt.value)) chosen.delete(opt.value);
        else chosen.add(opt.value);
        item.setAttribute('aria-pressed', chosen.has(opt.value) ? 'true' : 'false');
        input.value = [...chosen].join(',');
      });
      popup.appendChild(item);
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ctx.commit(); }
      if (e.key === 'Escape') { e.preventDefault(); ctx.cancel(); }
    });
    return ctx.done({ value: () => input.value, outside: 'commit' });
  },

  date(ctx) {
    const doc = ctx.wrapper.ownerDocument;
    const box = ctx.cellBox({ border: true, interactive: true });
    box.innerHTML = '';
    const input = doc.createElement('input');
    input.type = 'date';
    input.className = GRID_CLASSES.editor;
    input.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:none;';
    input.value = ctx.initialValue;
    box.appendChild(input);
    input.focus();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ctx.commit(); }
      if (e.key === 'Escape') { e.preventDefault(); ctx.cancel(); }
    });
    input.addEventListener('change', () => ctx.commit());
    return ctx.done({ value: () => input.value, outside: 'commit' });
  },
};

const editorRegistry = new Map();
export function registerCellEditor(name, factory) {
  editorRegistry.set(name, factory);
}
export function getRegisteredEditor(name) {
  return editorRegistry.get(name);
}
