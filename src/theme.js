// ---------------------------------------------------------------------------
// Theme model: the single source of truth for every colour the grid paints.
//
// The whole point of this module is that colours are *values read at draw
// time*, never caches. Nothing in the grid snapshots a colour, bakes a row
// background into an offscreen buffer, or keeps a style string around after
// construction. A theme switch therefore changes what the very next frame
// paints, everywhere at once, with no per-row work and no re-fetch.
// ---------------------------------------------------------------------------

export const DEFAULT_THEME = Object.freeze({
  // canvas tokens
  headerBg: '#E8E8E8',
  headerText: '#3D3D3D',
  headerBorder: '#C0C0C0',
  rowEven: '#FFFFFF',
  rowOdd: '#FFFFFF',
  cellBorder: '#D9D9D9',
  cellText: '#212121',
  loadingText: '#BFBFBF',
  skeletonBar: '#E4E7EB',
  skeletonSheen: 'rgba(255,255,255,0.65)',
  cellPadding: 10,
  selectionColor: '#2E75B6',
  selectionFill: 'rgba(46,117,182,0.10)',
  selRowBg: 'rgba(46,117,182,0.12)',
  hoverRowBg: 'rgba(0,0,0,0.045)',
  scrollbarBg: '#F0F0F0',
  scrollbarThumb: '#C0C0C0',
  scrollbarArrow: '#6B6B6B',
  scrollbarRadius: 4,
  gridRadius: 0,
  overlayRadius: 6,
  controlRadius: 4,
  frozenBorder: '#878787',
  filterIconBg: 'rgba(245,158,11,0.18)',
  filterIconColor: '#C87B00',
  sortIconBg: 'rgba(46,117,182,0.12)',
  sortIconColor: '#2E75B6',
  headerIconColor: 'rgba(0,0,0,0.28)',
  hiddenColIndicator: '#94A3B8',
  editableCellBg: undefined,
  readonlyCellBg: '#F5F5F5',
  editedCellBg: undefined,
  imagePlaceholderBg: '#F1F5F9',
  imageErrorBg: '#FEE2E2',
  imageErrorIcon: '#DC2626',
  fontSize: 13,
  headerFontSize: 13,
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  locale: 'en-US',
  invalidCellBorder: '#dc2626',
  deletedRowFill: 'rgba(239,68,68,0.10)',
  deletedRowStrike: 'rgba(239,68,68,0.55)',
  dragGhostShadow: 'rgba(15,23,42,0.30)',
  dragIndicatorFill: 'rgba(59,130,246,0.12)',
  dragIndicatorLine: '#3b82f6',

  // DOM surface tokens
  overlayBg: '#FFFFFF',
  overlayBorder: '#D0D0D0',
  overlayHeaderBg: '#F5F5F5',
  overlayDivider: '#E0E0E0',
  overlayText: '#212121',
  overlayMutedText: '#595959',
  overlayHintText: '#6E6E6E',
  overlayHoverBg: '#F5F5F5',
  overlayItemHoverBg: '#F0F0F0',
  overlayShadow: '0 4px 16px rgba(0,0,0,0.15)',
  overlayMenuShadow: '0 4px 12px rgba(0,0,0,0.15)',
  overlayAccentText: '#FFFFFF',
  pagerBg: '#f8fafc',
  pagerText: '#1e293b',
  pagerBorder: '#e2e8f0',
  pagerButtonBg: '#ffffff',
  pagerButtonBorder: '#cbd5e1',
});

// GridTheme key -> --jhg-* CSS variable. Only the DOM-reachable tokens are
// bridged; canvas-only colours have no variable.
export const THEME_CSS_VARS = Object.freeze({
  overlayBg: '--jhg-overlay-bg',
  overlayBorder: '--jhg-overlay-border',
  overlayHeaderBg: '--jhg-overlay-header-bg',
  overlayDivider: '--jhg-overlay-divider',
  overlayText: '--jhg-overlay-text',
  overlayMutedText: '--jhg-overlay-muted-text',
  overlayHintText: '--jhg-overlay-hint-text',
  overlayHoverBg: '--jhg-overlay-hover-bg',
  overlayItemHoverBg: '--jhg-overlay-item-hover-bg',
  overlayShadow: '--jhg-overlay-shadow',
  overlayMenuShadow: '--jhg-overlay-menu-shadow',
  overlayAccentText: '--jhg-overlay-accent-text',
  pagerBg: '--jhg-pager-bg',
  pagerText: '--jhg-pager-text',
  pagerBorder: '--jhg-pager-border',
  pagerButtonBg: '--jhg-pager-button-bg',
  pagerButtonBorder: '--jhg-pager-button-border',
  // two canvas tokens borrowed by DOM surfaces
  selectionColor: '--jhg-accent',
  fontFamily: '--jhg-font-family',
});

export function resolveTheme(patch) {
  // One shallow merge against the frozen defaults. The returned object is a
  // fresh, mutable, fully-populated theme; callers may keep mutating it (via
  // setTheme merges) without ever touching DEFAULT_THEME.
  const out = { ...DEFAULT_THEME };
  if (patch && typeof patch === 'object') {
    for (const key of Object.keys(patch)) {
      if (key in DEFAULT_THEME) out[key] = patch[key];
    }
  }
  if (out.headerFontSize === undefined) out.headerFontSize = out.fontSize;
  return out;
}

export function mergeTheme(theme, patch) {
  // In-place merge so every component that holds a reference to the same
  // theme object sees the new values without being rewired.
  if (!patch || typeof patch !== 'object') return theme;
  for (const key of Object.keys(patch)) {
    if (key in DEFAULT_THEME) theme[key] = patch[key];
  }
  if (theme.headerFontSize === undefined) theme.headerFontSize = theme.fontSize;
  return theme;
}

// Push the DOM-reachable theme tokens onto an element as CSS custom properties.
// Called once at construction and again on every setTheme, so open editor
// popups (which inherit these variables) restyle in the same frame the canvas
// repaints. Values are emitted as var(--jhg-x, <theme value>) by the injected
// stylesheet, so host CSS overriding a variable still wins.
export function applyThemeCssVars(theme, el) {
  if (!el || el.style === undefined) return;
  for (const key of Object.keys(THEME_CSS_VARS)) {
    const v = theme[key];
    if (v === undefined || v === null) continue;
    el.style.setProperty(THEME_CSS_VARS[key], String(v));
  }
}
