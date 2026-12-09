// ---------------------------------------------------------------------------
// Built-in cell renderers. Each is a factory returning a draw function that
// reads the theme from its per-frame args — nothing is colour-cached, so a
// setTheme() restyles a custom-rendered cell on the next frame like any other.
// ---------------------------------------------------------------------------

function drawText(ctx, args, str, opts = {}) {
  const { x, y, w, h, theme, padding } = args;
  const align = opts.align || 'left';
  ctx.save();
  ctx.font = `${opts.bold ? 'bold ' : ''}${opts.size || theme.fontSize}px ${theme.fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = align;
  ctx.fillStyle = opts.color || theme.cellText;
  const tx = align === 'right' ? x + w - padding
    : align === 'center' ? x + w / 2 : x + padding;
  ctx.fillText(String(str ?? ''), tx, y + h / 2, w - 2 * padding);
  ctx.restore();
}

export const CellRenderers = {
  number(opts = {}) {
    const fmt = new Intl.NumberFormat(opts.locale || undefined, {
      minimumFractionDigits: opts.decimals,
      maximumFractionDigits: opts.decimals,
    });
    return (ctx, args) => {
      const n = Number(args.value);
      if (!Number.isFinite(n)) return;
      const text = opts.negative === 'parens' && n < 0 ? `(${fmt.format(Math.abs(n))})` : fmt.format(n);
      drawText(ctx, args, text, {
        align: 'right',
        color: n < 0 && opts.negativeColor ? opts.negativeColor : undefined,
      });
    };
  },

  currency(opts = {}) {
    const fmt = new Intl.NumberFormat(opts.locale || undefined, {
      style: 'currency',
      currency: opts.currency || 'USD',
      minimumFractionDigits: opts.decimals,
      maximumFractionDigits: opts.decimals,
    });
    return (ctx, args) => {
      const n = Number(args.value);
      if (!Number.isFinite(n)) return;
      drawText(ctx, args, fmt.format(n), {
        align: 'right',
        color: n < 0 && opts.negativeColor ? opts.negativeColor : undefined,
      });
    };
  },

  date(opts = {}) {
    const fmt = new Intl.DateTimeFormat(opts.locale || undefined,
      opts.dateStyle ? { dateStyle: opts.dateStyle } : undefined);
    return (ctx, args) => {
      if (args.value === null || args.value === undefined || args.value === '') return;
      const d = new Date(args.value);
      const text = Number.isNaN(d.getTime()) ? String(args.value)
        : opts.format ? fmt.format(d) : fmt.format(d);
      drawText(ctx, args, text, { align: opts.align || 'left' });
    };
  },

  badge(opts = {}) {
    const map = opts.colorMap || {};
    return (ctx, args) => {
      const key = String(args.value ?? '');
      const c = map[key] || {};
      const { x, y, w, h, theme } = args;
      ctx.save();
      ctx.font = `${theme.fontSize}px ${theme.fontFamily}`;
      const tw = ctx.measureText(key).width + 14;
      const bx = x + (w - tw) / 2;
      const by = y + (h - 18) / 2;
      ctx.fillStyle = c.bg || theme.sortIconBg;
      roundRectPath(ctx, bx, by, tw, 18, 9);
      ctx.fill();
      ctx.fillStyle = c.fg || theme.sortIconColor;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.fillText(key, bx + tw / 2, y + h / 2 + 0.5);
      ctx.restore();
    };
  },

  checkmark(opts = {}) {
    return (ctx, args) => {
      const truthy = args.value === true || args.value === 'true' || args.value === 1;
      const falsy = args.value === false || args.value === 'false' || args.value === 0;
      if (!truthy && !(opts.showFalse && falsy)) return;
      const { x, y, w, h, theme } = args;
      ctx.save();
      ctx.strokeStyle = truthy ? (opts.trueColor || theme.selectionColor)
        : (opts.falseColor || theme.loadingText);
      ctx.lineWidth = 2;
      const cx = x + w / 2;
      const cy = y + h / 2;
      ctx.beginPath();
      if (truthy) {
        ctx.moveTo(cx - 5, cy);
        ctx.lineTo(cx - 1, cy + 4);
        ctx.lineTo(cx + 6, cy - 5);
      } else {
        ctx.moveTo(cx - 4, cy - 4);
        ctx.lineTo(cx + 4, cy + 4);
        ctx.moveTo(cx + 4, cy - 4);
        ctx.lineTo(cx - 4, cy + 4);
      }
      ctx.stroke();
      ctx.restore();
    };
  },

  progressBar(opts = {}) {
    const max = opts.max ?? 100;
    return (ctx, args) => {
      const n = Number(args.value);
      if (!Number.isFinite(n)) return;
      const { x, y, w, h, theme } = args;
      const barH = 8;
      const by = y + (h - barH) / 2;
      ctx.save();
      ctx.fillStyle = theme.scrollbarBg;
      roundRectPath(ctx, x + theme.cellPadding, by, w - 2 * theme.cellPadding, barH, 4);
      ctx.fill();
      ctx.fillStyle = theme.selectionColor;
      const fw = (w - 2 * theme.cellPadding) * Math.min(1, Math.max(0, n / max));
      roundRectPath(ctx, x + theme.cellPadding, by, fw, barH, 4);
      ctx.fill();
      if (opts.showLabel) args.text(String(n), { align: 'right' });
      ctx.restore();
    };
  },

  link(opts = {}) {
    return (ctx, args) => {
      drawText(ctx, args, String(args.value ?? ''), {
        align: opts.align || 'left',
        color: opts.color || args.theme.selectionColor,
      });
    };
  },

  dropdown(opts = {}) {
    return (ctx, args) => {
      const { x, y, w, h, theme } = args;
      drawText(ctx, args, args.value === null || args.value === undefined
        ? (opts.placeholder || '') : String(args.value));
      ctx.save();
      ctx.fillStyle = theme.headerIconColor;
      const ax = x + w - 14;
      const ay = y + h / 2;
      ctx.beginPath();
      ctx.moveTo(ax, ay - 2);
      ctx.lineTo(ax + 8, ay - 2);
      ctx.lineTo(ax + 4, ay + 3);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };
  },

  multiselect(opts = {}) {
    return (ctx, args) => {
      const vals = Array.isArray(args.value) ? args.value
        : args.value ? String(args.value).split(',') : [];
      drawText(ctx, args, vals.length ? vals.join(', ') : (opts.placeholder || ''));
    };
  },

  checkbox() {
    // Handled natively by the renderer for type:'checkbox'; this factory
    // exists so CellRenderers.checkbox() is a complete API surface.
    return (ctx, args) => {
      const { x, y, w, h, theme } = args;
      const size = 14;
      const cx = x + w / 2;
      const cy = y + h / 2;
      ctx.save();
      ctx.strokeStyle = theme.selectionColor;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx - size / 2, cy - size / 2, size, size);
      const on = args.value === true || args.value === 'true' || args.value === 1;
      if (on) {
        ctx.beginPath();
        ctx.moveTo(cx - 4, cy);
        ctx.lineTo(cx - 1, cy + 4);
        ctx.lineTo(cx + 5, cy - 4);
        ctx.stroke();
      }
      ctx.restore();
    };
  },

  radio(opts = {}) {
    return (ctx, args) => {
      const { x, y, h, theme } = args;
      const options = typeof opts.options === 'function' ? opts.options(args.rowData) : (opts.options || []);
      let cx = x + theme.cellPadding;
      const cy = y + h / 2;
      ctx.save();
      ctx.font = `${theme.fontSize}px ${theme.fontFamily}`;
      ctx.textBaseline = 'middle';
      for (const o of options) {
        const val = typeof o === 'string' ? o : o.value;
        const label = typeof o === 'string' ? o : (o.label || o.value);
        ctx.strokeStyle = theme.selectionColor;
        ctx.beginPath();
        ctx.arc(cx + 6, cy, 6, 0, Math.PI * 2);
        ctx.stroke();
        if (String(args.value) === String(val)) {
          ctx.fillStyle = theme.selectionColor;
          ctx.beginPath();
          ctx.arc(cx + 6, cy, 3, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = theme.cellText;
        ctx.textAlign = 'left';
        ctx.fillText(label, cx + 16, cy);
        cx += 16 + ctx.measureText(label).width + 12;
      }
      ctx.restore();
    };
  },

  button(opts = {}) {
    return (ctx, args) => {
      const { x, y, w, h, theme } = args;
      const label = typeof opts.label === 'function'
        ? opts.label(args.rowData, args.rowIndex)
        : (opts.label || 'Button');
      if (label === null) return;
      ctx.save();
      ctx.fillStyle = theme.selectionColor;
      const bw = Math.min(w - 12, Math.max(48, ctx.measureText(label).width + 20));
      roundRectPath(ctx, x + (w - bw) / 2, y + (h - 22) / 2, bw, 22, theme.controlRadius);
      ctx.fill();
      ctx.fillStyle = theme.overlayAccentText;
      ctx.font = `${theme.fontSize}px ${theme.fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + w / 2, y + h / 2 + 0.5);
      ctx.restore();
    };
  },

  image() {
    // Placeholder only (ImageCache/async decode is out of scope); still
    // theme-driven so the placeholder tint switches live.
    return (ctx, args) => {
      const { x, y, w, h, theme } = args;
      ctx.save();
      ctx.fillStyle = theme.imagePlaceholderBg;
      ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
      ctx.fillStyle = theme.loadingText;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `${theme.fontSize}px ${theme.fontFamily}`;
      ctx.fillText('🖼', x + w / 2, y + h / 2);
      ctx.restore();
    };
  },
};

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export const BuiltinRenderers = CellRenderers;

const rendererRegistry = new Map();
export function registerCellRenderer(name, factory) {
  rendererRegistry.set(name, factory);
}
export function getRegisteredRenderer(name) {
  return rendererRegistry.get(name);
}
