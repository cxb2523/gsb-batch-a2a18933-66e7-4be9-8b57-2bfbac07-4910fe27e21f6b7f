// ---------------------------------------------------------------------------
// GRID_CLASSES: stable class names for every real-DOM surface.
// ---------------------------------------------------------------------------

export const GRID_CLASSES = Object.freeze({
  root: 'jhg-root',
  loading: 'jhg-loading',
  empty: 'jhg-empty',
  tooltip: 'jhg-tooltip',
  overlay: 'jhg-overlay',
  panel: 'jhg-panel',
  dialog: 'jhg-dialog',
  menu: 'jhg-menu',
  menuItem: 'jhg-menu-item',
  btn: 'jhg-btn',
  pager: 'jhg-pager',
  pagerBtn: 'jhg-pager-btn',
  editor: 'jhg-editor',
  chip: 'jhg-chip',
  chipContains: 'jhg-chip-contains',
  treeGroup: 'jhg-tree-group',
  treeToggle: 'jhg-tree-toggle',
});

export const VERSION = '0.5.1';

export const SUPPORTED_BROWSERS = Object.freeze({
  chrome: 99,
  edge: 99,
  firefox: 112,
  safari: 15.4,
});

// ---------------------------------------------------------------------------
// The single injected stylesheet per document (id="jhgrid-styles"). Only
// motion/focus/layout primitives live here; colours come from --jhg-* custom
// properties (set inline per grid) so a missing stylesheet degrades to
// "no animation" rather than an unstyled widget.
//
// A document-level ref count means 100 grids share one <style> element, and
// destroying the last grid removes it — repeated grid construction/teardown
// never accumulates stylesheets.
// ---------------------------------------------------------------------------

const STYLE_ID = 'jhgrid-styles';
let styleRefs = 0;

export function ensureGridStyles(doc = globalThis.document) {
  styleRefs += 1;
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.${GRID_CLASSES.root} { position: relative; box-sizing: border-box; }
.${GRID_CLASSES.root} *, .${GRID_CLASSES.root} *::before, .${GRID_CLASSES.root} *::after { box-sizing: border-box; }
.${GRID_CLASSES.root} canvas { display: block; }

.${GRID_CLASSES.overlay} {
  position: fixed; z-index: 10000;
  background: var(--jhg-overlay-bg, #fff);
  color: var(--jhg-overlay-text, #212121);
  border: 1px solid var(--jhg-overlay-border, #d0d0d0);
  border-radius: 6px;
  font: 13px var(--jhg-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  box-shadow: var(--jhg-overlay-shadow, 0 4px 16px rgba(0,0,0,.15));
  animation: jhg-overlay-in var(--jhg-motion-fast, 140ms) ease both;
}
.${GRID_CLASSES.menu} { box-shadow: var(--jhg-overlay-menu-shadow, 0 4px 12px rgba(0,0,0,.15)); padding: 4px; min-width: 160px; }
.${GRID_CLASSES.menuItem} {
  padding: 6px 12px; border-radius: 4px; cursor: default; white-space: nowrap;
  display: flex; align-items: center; gap: 8px;
}
.${GRID_CLASSES.menuItem}:hover, .${GRID_CLASSES.menuItem}:focus-visible {
  background: var(--jhg-overlay-item-hover-bg, #f0f0f0); outline: none;
}
.${GRID_CLASSES.menuItem}[aria-disabled="true"] { opacity: .45; pointer-events: none; }

.${GRID_CLASSES.panel}, .${GRID_CLASSES.dialog} { padding: 12px; }
.${GRID_CLASSES.panel} .jhg-panel-header, .${GRID_CLASSES.dialog} .jhg-panel-header {
  background: var(--jhg-overlay-header-bg, #f5f5f5);
  border-bottom: 1px solid var(--jhg-overlay-divider, #e0e0e0);
  margin: -12px -12px 8px; padding: 8px 12px; border-radius: 6px 6px 0 0;
  font-weight: 600;
}

.${GRID_CLASSES.btn} {
  border: 1px solid var(--jhg-pager-button-border, #cbd5e1);
  background: var(--jhg-pager-button-bg, #fff);
  color: var(--jhg-overlay-text, #212121);
  border-radius: 4px; padding: 5px 12px; font-size: 13px; cursor: pointer;
}
.${GRID_CLASSES.btn}.jhg-btn-primary {
  background: var(--jhg-accent, #2e75b6); border-color: var(--jhg-accent, #2e75b6);
  color: var(--jhg-overlay-accent-text, #fff);
}
.${GRID_CLASSES.btn}:focus-visible { outline: 2px solid var(--jhg-focus-ring, var(--jhg-accent, #2e75b6)); outline-offset: 1px; }

.${GRID_CLASSES.editor}, .jhg-editor-box {
  position: absolute; margin: 0;
  border-radius: 3px; outline: none;
  min-width: 0;
}
.jhg-editor-box {
  padding: 0;
  border: 2px solid var(--jhg-accent, #2e75b6);
  background: var(--jhg-overlay-bg, #fff);
}
.${GRID_CLASSES.editor} {
  padding: 0 8px;
  border: none;
  background: var(--jhg-overlay-bg, #fff);
  color: var(--jhg-overlay-text, #212121);
  font: 13px var(--jhg-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
}
.${GRID_CLASSES.pager} {
  display: flex; align-items: center; gap: 8px; padding: 6px 10px;
  background: var(--jhg-pager-bg, #f8fafc); color: var(--jhg-pager-text, #1e293b);
  border-top: 1px solid var(--jhg-pager-border, #e2e8f0); font-size: 13px;
}
.${GRID_CLASSES.pagerBtn} {
  border: 1px solid var(--jhg-pager-button-border, #cbd5e1);
  background: var(--jhg-pager-button-bg, #fff); color: var(--jhg-pager-text, #1e293b);
  border-radius: 4px; padding: 3px 9px; cursor: pointer; font-size: 13px;
}
.${GRID_CLASSES.pagerBtn}:disabled { opacity: .45; cursor: default; }

.${GRID_CLASSES.loading}, .${GRID_CLASSES.empty} {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  background: var(--jhg-overlay-bg, #fff); color: var(--jhg-overlay-muted-text, #595959);
  font: 13px var(--jhg-font-family, sans-serif); pointer-events: none;
}
.${GRID_CLASSES.tooltip} {
  position: fixed; z-index: 10001; max-width: 320px;
  background: var(--jhg-overlay-bg, #fff); color: var(--jhg-overlay-text, #212121);
  border: 1px solid var(--jhg-overlay-border, #d0d0d0); border-radius: 4px;
  padding: 4px 8px; font-size: 12px; box-shadow: var(--jhg-overlay-menu-shadow, 0 4px 12px rgba(0,0,0,.15));
  pointer-events: none;
}
.jhg-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
@keyframes jhg-overlay-in { from { opacity: 0; transform: translateY(-2px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  .${GRID_CLASSES.overlay} { animation: none; }
}
`;
  doc.head.appendChild(style);
}

export function releaseGridStyles(doc = globalThis.document) {
  styleRefs = Math.max(0, styleRefs - 1);
  if (styleRefs === 0) {
    doc.getElementById(STYLE_ID)?.remove();
  }
}

// ---------------------------------------------------------------------------
// Shared popup re-anchor loop. Every open body-level popup registers one
// anchor function instead of attaching its own scroll/resize pair. A burst of
// scroll/resize events is coalesced into a single animation frame, and the
// measure pass fully drains before the write pass, so re-anchoring costs one
// forced layout per frame regardless of how many popups exist.
// ---------------------------------------------------------------------------

const anchors = new Set();
let anchorScheduled = false;

function flushAnchors() {
  anchorScheduled = false;
  // measure pass: collect rects first (forced layout happens here, once)...
  const entries = [];
  for (const fn of anchors) {
    try {
      const r = fn.measure();
      entries.push([fn, r]);
    } catch { /* a removed popup's anchor is dropped below */ }
  }
  // ...write pass: apply styles without reading layout back.
  for (const [fn, rect] of entries) {
    try { fn.apply(rect); } catch { /* ignore dead popups */ }
  }
}

function scheduleAnchorFlush(doc) {
  if (anchorScheduled) return;
  anchorScheduled = true;
  doc.defaultView.requestAnimationFrame(flushAnchors);
}

export function registerPopupAnchor(doc, measure, apply) {
  const entry = { measure, apply };
  anchors.add(entry);
  const listener = () => scheduleAnchorFlush(doc);
  doc.addEventListener('scroll', listener, true);
  doc.defaultView.addEventListener('resize', listener);
  // Returns the single dispose call used when the popup closes or the grid
  // dies. Repeated setTheme calls do not touch this registry, so theme
  // toggling can neither leak nor duplicate listeners.
  return function dispose() {
    anchors.delete(entry);
    doc.removeEventListener('scroll', listener, true);
    doc.defaultView.removeEventListener('resize', listener);
  };
}
