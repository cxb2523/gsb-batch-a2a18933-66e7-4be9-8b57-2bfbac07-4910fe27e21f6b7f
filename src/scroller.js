// ---------------------------------------------------------------------------
// Scroller: wheel glide + drag-thumb scrolling, driven entirely through the
// renderer's geometry. One rAF loop per grid, started on demand and stopped
// when motion settles — so an idle grid (even after hundreds of theme
// toggles) holds no pending frame callbacks.
//
// Theme switching is orthogonal to this module: it never reads colours, and a
// setTheme() call neither starts nor stops motion. A frame painted mid-glide
// after a switch uses the new theme because the draw always reads the live
// theme object, so inertia can never produce an old-coloured frame.
// ---------------------------------------------------------------------------

export class Scroller {
  constructor(renderer, { scrollEaseMs = 150, onFrame } = {}) {
    this.renderer = renderer;
    this.scrollEaseMs = scrollEaseMs;
    this.onFrame = onFrame || (() => {});
    this._raf = null;
    this._glide = null; // {from, to, start, duration, axis}
    this._thumbDrag = null;
  }

  get animating() { return this._raf !== null; }

  /** Wheel delta (pixels, positive = scroll down/right). */
  wheel(deltaX, deltaY, trackpad) {
    const r = this.renderer;
    // Sub-row deltas (precision trackpads) are applied immediately, no glide.
    if (trackpad || this.scrollEaseMs === 0) {
      this._stopGlide();
      r.setScroll(r.scrollTop + deltaY, r.scrollLeft + deltaX);
      this.onFrame();
      return;
    }
    this._startGlide(
      r.scrollTop, Math.min(r.maxScrollTop, r.scrollTop + deltaY),
      r.scrollLeft, Math.min(r.maxScrollLeft, r.scrollLeft + deltaX),
    );
  }

  _startGlide(fromTop, toTop, fromLeft, toLeft) {
    if (toTop === fromTop && toLeft === fromLeft) return;
    this._glide = {
      fromTop, toTop, fromLeft, toLeft,
      start: performance.now(),
      duration: this.scrollEaseMs,
    };
    // First share is applied in the SAME task as the wheel event so the view
    // moves at once rather than waiting out a frame.
    this._applyGlide(performance.now());
    this._ensureLoop();
  }

  _applyGlide(now) {
    const g = this._glide;
    if (!g) return;
    const p = Math.min(1, (now - g.start) / g.duration);
    const eased = 1 - Math.pow(1 - p, 3); // easeOutCubic
    this.renderer.setScroll(
      g.fromTop + (g.toTop - g.fromTop) * eased,
      g.fromLeft + (g.toLeft - g.fromLeft) * eased,
    );
    if (p >= 1) this._glide = null;
  }

  _stopGlide() {
    this._glide = null;
  }

  /** Begin a scrollbar-thumb drag. pos is the pointer client coord. */
  beginThumbDrag(axis, pointerPos) {
    const r = this.renderer;
    this._stopGlide();
    if (axis === 'v') {
      const trackH = r.viewH - r.headerHeight - (r.maxScrollLeft > 0 ? r.scrollbarSize : 0);
      const total = r.maxScrollTop + r.bodyHeight;
      const thumbH = Math.max(24, (r.bodyHeight / total) * trackH);
      const trackY = r.headerHeight;
      const thumbY = trackY + (r.scrollTop / r.maxScrollTop) * (trackH - thumbH);
      this._thumbDrag = {
        axis, pointerPos, thumbY, thumbH, trackH,
        scrollAtStart: r.scrollTop, trackLen: trackH,
      };
    } else {
      const trackW = r.viewW - (r.maxScrollTop > 0 ? r.scrollbarSize : 0);
      const total = r.maxScrollLeft + r.viewW;
      const thumbW = Math.max(24, (r.viewW / total) * trackW);
      const thumbX = (r.scrollLeft / r.maxScrollLeft) * (trackW - thumbW);
      this._thumbDrag = {
        axis, pointerPos, thumbX, thumbW, trackW,
        scrollAtStart: r.scrollLeft, trackLen: trackW,
      };
    }
  }

  updateThumbDrag(pointerPos) {
    const d = this._thumbDrag;
    if (!d) return;
    const r = this.renderer;
    const delta = pointerPos - d.pointerPos;
    if (d.axis === 'v') {
      const movable = d.trackLen - d.thumbH;
      const ratio = movable > 0 ? delta / movable : 0;
      r.setScroll(d.scrollAtStart + ratio * r.maxScrollTop, undefined);
    } else {
      const movable = d.trackLen - d.thumbW;
      const ratio = movable > 0 ? delta / movable : 0;
      r.setScroll(undefined, d.scrollAtStart + ratio * r.maxScrollLeft);
    }
    this.onFrame();
  }

  endThumbDrag() {
    this._thumbDrag = null;
  }

  jumpTo(axis, pointerPos, trackStart) {
    const r = this.renderer;
    if (axis === 'v') {
      const ratio = (pointerPos - trackStart) / (r.viewH - r.headerHeight);
      r.setScroll(ratio * r.maxScrollTop, undefined);
    }
    this.onFrame();
  }

  _ensureLoop() {
    if (this._raf !== null) return;
    const tick = (now) => {
      if (this._glide) {
        this._applyGlide(now);
        this.onFrame();
      }
      if (this._glide) {
        this._raf = requestAnimationFrame(tick);
      } else {
        this._raf = null;
      }
    };
    this._raf = requestAnimationFrame(tick);
  }

  /** Stop all motion immediately (used by destroy). */
  dispose() {
    this._glide = null;
    this._thumbDrag = null;
    if (this._raf !== null) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
  }
}
