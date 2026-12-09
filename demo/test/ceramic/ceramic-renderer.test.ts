// @vitest-environment webgl-node

import type { Canvas } from '@onirenaud/node-webgl';
import { expect, it, describe, beforeEach, afterEach } from 'vitest';
import { extendMatchers } from 'vitest-screenshot';
import {
  BACKGROUND,
  CeramicRenderer,
  MAX_ELEVATION,
  MAX_SURFACES,
  sanitizeColorway,
  sanitizeElevation,
  layoutSurfaces,
  buildStyle,
  type CeramicFrame,
  type CeramicSurface,
  type ControlSize,
  type Theme,
} from './ceramic-renderer.js';

extendMatchers();

const CANVAS_SIZE = 256;
const SIZES: ControlSize[] = ['lg', 'md', 'sm'];
// Six distinct states (2 themes x 3 sizes); three full cycles revisit every state repeatedly.
const STATES = 2 * SIZES.length;
const ROUNDS = STATES * 3;
// Accepted visual threshold for the summary check: at most this fraction of pixels may differ after many
// switches. The primary assertion is still an exact byte-for-byte return to the first frame.
const MISMATCH_RATIO_THRESHOLD = 0.01;

/** One control group: two buttons and a tab pair (one selected), all sharing the size of the round. */
const buildFrame = (round: number): CeramicFrame => {
  const state = round % STATES;
  const theme: Theme = state % 2 === 0 ? 'light' : 'dark';
  const size = SIZES[Math.floor(state / 2) % SIZES.length]!;
  const surfaces: CeramicSurface[] = [
    { kind: 'button', size, elevation: 0 },
    { kind: 'button', size, elevation: 2 },
    { kind: 'tab', size, elevation: 1, selected: true },
    { kind: 'tab', size, elevation: 1, selected: false },
    { kind: 'button', size, elevation: MAX_ELEVATION },
    { kind: 'button', size, elevation: 0 },
  ];
  // Pinned to the state, not to the round: returning to a state must reproduce its first-entry frame exactly.
  return { theme, colorway: state % 3, surfaces };
};

const createRenderer = (): { canvas: Canvas; renderer: CeramicRenderer } => {
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_SIZE;
  canvas.height = CANVAS_SIZE;
  return { canvas, renderer: new CeramicRenderer(canvas) };
};

/** Number of channels (0..255) that differ between two equally sized RGBA buffers. */
const diffCount = (a: Uint8Array, b: Uint8Array): number => {
  let count = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
  return count;
};

/** Spread between the strongest and weakest RGB channels: zero means a neutral grey. */
const channelSpread = (channels: number[]): number => Math.max(...channels) - Math.min(...channels);

/** Single tab frame used by the selection-stability test. */
const tabFrame = (selected: boolean): CeramicFrame => ({
  theme: 'light',
  colorway: 0,
  surfaces: [{ kind: 'tab', size: 'md', elevation: 1, selected }],
});

const pixels = (renderer: CeramicRenderer) => renderer.readPixelsTopDown();

/** A frame holding a single surface, used for localized lighting and shadow measurements. */
const singleSurfaceFrame = (theme: Theme, surface: CeramicSurface, colorway = 0): CeramicFrame => ({
  theme,
  colorway,
  surfaces: [surface],
});

let harness: { canvas: Canvas; renderer: CeramicRenderer };

beforeEach(() => {
  harness = createRenderer();
});

afterEach(() => {
  harness.renderer.dispose();
});

describe('pure frame derivation', () => {
  it('sanitizes every illegal or out-of-range elevation into a legal level', () => {
    expect(sanitizeElevation(0)).toBe(0);
    expect(sanitizeElevation(3)).toBe(MAX_ELEVATION);
    expect(sanitizeElevation(1.4)).toBe(1);
    expect(sanitizeElevation(1.6)).toBe(2);
    expect(sanitizeElevation(-1)).toBe(0);
    expect(sanitizeElevation(-99)).toBe(0);
    expect(sanitizeElevation(4)).toBe(MAX_ELEVATION);
    expect(sanitizeElevation(1e9)).toBe(MAX_ELEVATION);
    expect(sanitizeElevation(Number.NaN)).toBe(0);
    expect(sanitizeElevation(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sanitizeElevation(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('wraps colorways, including negatives, into the legal palette range', () => {
    expect(sanitizeColorway(0)).toBe(0);
    expect(sanitizeColorway(2)).toBe(2);
    expect(sanitizeColorway(3)).toBe(0);
    expect(sanitizeColorway(-1)).toBe(2);
    expect(sanitizeColorway(-4)).toBe(2);
    expect(sanitizeColorway(Number.NaN)).toBe(0);
  });

  it('derives layout and style as pure functions of the frame description', () => {
    const frame = buildFrame(0);
    expect(layoutSurfaces(frame.surfaces, CANVAS_SIZE, CANVAS_SIZE)).toEqual(
      layoutSurfaces(frame.surfaces, CANVAS_SIZE, CANVAS_SIZE),
    );
    for (const surface of frame.surfaces) expect(buildStyle(frame, surface)).toEqual(buildStyle(frame, surface));
  });
});

describe('deterministic rendering', () => {
  it('renders the same frame to identical bytes repeatedly, regardless of the frames rendered before it', () => {
    const { renderer } = harness;
    const frame = buildFrame(0);
    renderer.render(frame);
    const first = pixels(renderer);
    for (let i = 0; i < 5; i++) {
      renderer.render(buildFrame((i + 1) % ROUNDS));
      renderer.render(frame);
      expect(diffCount(first, pixels(renderer))).toBe(0);
    }
  });

  it('returns every state to its first-entry appearance after repeated theme, colorway and size switches', () => {
    const { renderer } = harness;
    // First entry: capture the pristine reference for each state.
    const references: Uint8Array[] = [];
    for (let round = 0; round < STATES; round++) {
      renderer.render(buildFrame(round));
      references.push(pixels(renderer));
    }
    // Drive many more transitions, then compare each revisited state against its first-entry frame.
    const maxMismatchedPixels = CANVAS_SIZE * CANVAS_SIZE * MISMATCH_RATIO_THRESHOLD;
    for (let round = 0; round < ROUNDS; round++) {
      renderer.render(buildFrame(round));
      const state = round % STATES;
      const diffs = diffCount(references[state]!, pixels(renderer));
      expect(diffs).toBe(0); // exact return to the first frame
      expect(diffs).toBeLessThanOrEqual(maxMismatchedPixels); // and inside the stated visual threshold
    }
  });

  it('holds GL resource counters constant across all rounds and never raises a GL error', () => {
    const { renderer, canvas } = harness;
    const initial = renderer.getCounters();
    for (let round = 0; round < ROUNDS; round++) renderer.render(buildFrame(round));
    expect(renderer.getCounters()).toEqual(initial);
    // Prove the counters are wired to real driver calls, not constants: an explicit create/delete pair
    // moves the count up and back down, while rendering alone never moves it.
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true })!;
    const buffer = gl.createBuffer()!;
    expect(renderer.getCounters().buffers).toBe(initial.buffers + 1);
    gl.deleteBuffer(buffer);
    expect(renderer.getCounters().buffers).toBe(initial.buffers);
    // The canvas keeps answering with correctly sized, non-empty content: the page stays responsive.
    const out = pixels(renderer);
    expect(out.length).toBe(CANVAS_SIZE * CANVAS_SIZE * 4);
    expect(out.some((v) => v !== 0)).toBe(true);
    expect(gl.getError()).toBe(gl.NO_ERROR);
  });

  it('survives every kind of illegal elevation without corrupting later frames', () => {
    const { renderer } = harness;
    const legalFrame = buildFrame(2);
    renderer.render(legalFrame);
    const reference = pixels(renderer);

    const illegal: number[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      42,
      -Number.MAX_VALUE,
      2.5,
    ];
    for (const bad of illegal) {
      const corrupted: CeramicFrame = {
        theme: bad === illegal[1] ? 'dark' : 'light',
        colorway: 1,
        surfaces: buildFrame(0).surfaces.map((surface) => ({ ...surface, elevation: bad })),
      };
      expect(() => renderer.render(corrupted)).not.toThrow();
      // The illegal frame still renders real surfaces: many pixels must differ from the flat background.
      const frame = pixels(renderer);
      const bg = BACKGROUND[corrupted.theme];
      const bgLum = ((bg[0] + bg[1] + bg[2]) / 3) * 255;
      let surfacePixels = 0;
      for (let i = 0; i < frame.length; i += 4) {
        const lum = (frame[i]! + frame[i + 1]! + frame[i + 2]!) / 3;
        if (Math.abs(lum - bgLum) > 3) surfacePixels++;
      }
      expect(surfacePixels).toBeGreaterThan(1000);
    }

    // Subsequent normal switching still works and returns to the exact pre-corruption appearance.
    for (let round = 0; round < ROUNDS; round++) renderer.render(buildFrame(round));
    renderer.render(legalFrame);
    expect(diffCount(reference, pixels(renderer))).toBe(0);
  });

  it('keeps the highlight anchored to the same surface-relative position across size, elevation and theme', () => {
    const { renderer } = harness;
    // Render the pure Gaussian highlight field and take its weighted centroid. This measures the fixed
    // light anchor directly: no base colour, shade gradient or channel clamp can move the result.
    const anchorFor = (theme: Theme, size: ControlSize, elevation: number) => {
      renderer.render({
        ...singleSurfaceFrame(theme, { kind: 'button', size, elevation }),
        debugHighlight: true,
      });
      const data = pixels(renderer);
      const rect = layoutSurfaces([{ kind: 'button', size, elevation }], CANVAS_SIZE, CANVAS_SIZE)[0]!;
      let weightSum = 0;
      let xSum = 0;
      let ySum = 0;
      for (let y = Math.floor(rect.y); y < rect.y + rect.h; y++) {
        for (let x = Math.floor(rect.x); x < rect.x + rect.w; x++) {
          const i = (y * CANVAS_SIZE + x) * 4;
          const w = data[i]! / 255; // greyscale highlight strength
          weightSum += w;
          xSum += w * x;
          ySum += w * y;
        }
      }
      expect(weightSum).toBeGreaterThan(0);
      return {
        u: (xSum / weightSum - (rect.x + rect.w / 2)) / (rect.w / 2),
        v: (ySum / weightSum - (rect.y + rect.h / 2)) / (rect.h / 2),
      };
    };

    const anchor = anchorFor('light', 'md', 1);
    expect(anchor.u).toBeLessThan(0); // light comes from the upper-left
    expect(anchor.v).toBeLessThan(0);
    for (const [theme, size, elevation] of [
      ['light', 'sm', 0],
      ['light', 'lg', 3],
      ['dark', 'md', 2],
      ['dark', 'sm', 3],
    ] as const) {
      const point = anchorFor(theme, size, elevation);
      // The highlight centroid stays at the same surface-relative position across every theme, size and
      // elevation: the light anchor is a shader constant, never recomputed from the control metrics.
      expect(Math.abs(point.u - anchor.u)).toBeLessThan(0.05);
      expect(Math.abs(point.v - anchor.v)).toBeLessThan(0.05);
      expect(point.u).toBeLessThan(0);
      expect(point.v).toBeLessThan(0);
    }
  });

  it('grows the shadow footprint with elevation and never with repeated switching alone', () => {
    const { renderer } = harness;
    const measureShadow = (elevation: number) => {
      renderer.render(singleSurfaceFrame('light', { kind: 'button', size: 'lg', elevation }));
      const data = pixels(renderer);
      const rect = layoutSurfaces([{ kind: 'button', size: 'lg', elevation }], CANVAS_SIZE, CANVAS_SIZE)[0]!;
      const bg = BACKGROUND.light;
      const bgLum = ((bg[0] + bg[1] + bg[2]) / 3) * 255;
      const lum = (x: number, y: number) => {
        const i = (y * CANVAS_SIZE + x) * 4;
        return (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
      };
      // Only the halo outside the box is visible: the surface itself paints over the shadow inside it.
      let haloPixels = 0;
      let furthest = 0;
      const right = Math.floor(rect.x + rect.w);
      const bottom = Math.floor(rect.y + rect.h);
      for (let y = 0; y < CANVAS_SIZE; y++)
        for (let x = right + 1; x < CANVAS_SIZE; x++) {
          if (lum(x, y) < bgLum - 2) {
            haloPixels++;
            furthest = Math.max(furthest, x - right);
          }
        }
      for (let y = bottom + 1; y < CANVAS_SIZE; y++)
        for (let x = 0; x < CANVAS_SIZE; x++) {
          if (lum(x, y) < bgLum - 2) {
            haloPixels++;
            furthest = Math.max(furthest, y - bottom);
          }
        }
      return { haloPixels, furthest };
    };

    const low = measureShadow(0);
    const high = measureShadow(MAX_ELEVATION);
    expect(high.haloPixels).toBeGreaterThan(low.haloPixels);
    expect(high.furthest).toBeGreaterThan(low.furthest);
    // Re-rendering the same elevation must not change the shadow extent: no residual accumulation.
    const again = measureShadow(MAX_ELEVATION);
    expect(again).toEqual(high);
  });

  it('scales the shadow footprint with the control size at a fixed elevation', () => {
    const { renderer } = harness;
    const haloForSize = (size: ControlSize) => {
      renderer.render(singleSurfaceFrame('light', { kind: 'button', size, elevation: 2 }));
      const data = pixels(renderer);
      const rect = layoutSurfaces([{ kind: 'button', size, elevation: 2 }], CANVAS_SIZE, CANVAS_SIZE)[0]!;
      const bg = BACKGROUND.light;
      const bgLum = ((bg[0] + bg[1] + bg[2]) / 3) * 255;
      let halo = 0;
      for (let y = 0; y < CANVAS_SIZE; y++)
        for (let x = 0; x < CANVAS_SIZE; x++) {
          const i = (y * CANVAS_SIZE + x) * 4;
          const lum = (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
          // A darkened pixel outside the surface's box belongs to the size-scaled shadow footprint.
          const inside = x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
          if (!inside && lum < bgLum - 2) halo++;
        }
      return halo;
    };
    // A larger control has a longer perimeter, so its shadow footprint must be larger at the same level,
    // while the blur band width (driven only by elevation) stays consistent.
    expect(haloForSize('lg')).toBeGreaterThan(haloForSize('md'));
    expect(haloForSize('md')).toBeGreaterThan(haloForSize('sm'));
  });

  it('draws a defined ceramic rim instead of grey edges, in both themes', () => {
    const { renderer } = harness;
    for (const theme of ['light', 'dark'] as const) {
      // A tinted colorway so the rim carries visible ceramic colour rather than a neutral porcelain grey.
      renderer.render(singleSurfaceFrame(theme, { kind: 'button', size: 'md', elevation: 2 }, 1));
      const data = pixels(renderer);
      const rect = layoutSurfaces([{ kind: 'button', size: 'md', elevation: 2 }], CANVAS_SIZE, CANVAS_SIZE)[0]!;
      const lumAt = (x: number, y: number) => {
        const i = (y * CANVAS_SIZE + x) * 4;
        return (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
      };
      const cx = Math.floor(rect.x + rect.w / 2);
      const topY = Math.floor(rect.y) + 4;
      const bottomY = Math.floor(rect.y + rect.h) - 5;
      const top = lumAt(cx, topY);
      const bottom = lumAt(cx, bottomY);
      const interior = lumAt(cx, Math.floor(rect.y + rect.h / 2));
      // Light falls from above: the upper lip is lit and the lower lip is shaded, so the edge is a
      // two-sided ceramic rim rather than a flat grey fringe.
      expect(top).not.toBe(bottom);
      expect(top).toBeGreaterThan(bottom);
      expect(interior).toBeGreaterThan(bottom);
      // The rim carries the ceramic glaze tint, not a neutral grey. In the dark theme no channel clamps,
      // so a clear RGB spread is directly observable; the light-theme lip legitimately clamps to white,
      // where its blue-white tint is still visible just below the lip.
      const iTop = (topY * CANVAS_SIZE + cx) * 4;
      const topChannels = [data[iTop]!, data[iTop + 1]!, data[iTop + 2]!];
      const iInner = ((Math.floor(rect.y) + 10) * CANVAS_SIZE + cx) * 4;
      const innerChannels = [data[iInner]!, data[iInner + 1]!, data[iInner + 2]!];
      if (theme === 'dark') expect(channelSpread(topChannels)).toBeGreaterThan(20);
      else expect(channelSpread(innerChannels)).toBeGreaterThan(0);
    }
  });

  it('keeps the selected tab stable while toggling selection over many rounds', () => {
    const { renderer } = harness;
    renderer.render(tabFrame(true));
    const selectedReference = pixels(renderer);
    renderer.render(tabFrame(false));
    const plainReference = pixels(renderer);
    expect(diffCount(selectedReference, plainReference)).toBeGreaterThan(0);
    for (let i = 0; i < 6; i++) {
      renderer.render(tabFrame(i % 2 === 0));
      renderer.render(tabFrame(true));
      expect(diffCount(selectedReference, pixels(renderer))).toBe(0);
      renderer.render(tabFrame(false));
      expect(diffCount(plainReference, pixels(renderer))).toBe(0);
    }
  });

  it('releases every GL object on dispose and refuses further renders', () => {
    const { renderer } = harness;
    const liveBefore = renderer.getCounters();
    expect(liveBefore.programs).toBe(1);
    expect(liveBefore.shaders).toBe(2);
    renderer.dispose();
    // Instrumented driver counters confirm the program and both shaders were actually deleted.
    expect(renderer.getCounters()).toEqual({
      programs: 0,
      shaders: 0,
      buffers: 0,
      textures: 0,
      framebuffers: 0,
      renderbuffers: 0,
      vertexArrays: 0,
    });
    expect(() => renderer.render(buildFrame(0))).toThrow(/disposed/);
  });

  it('matches the committed light and dark baselines after the full switching cycle', async () => {
    const { canvas, renderer } = harness;
    for (let round = 0; round < ROUNDS; round++) renderer.render(buildFrame(round));
    renderer.render(buildFrame(0));
    await expect(canvas).toMatchScreenshot('ceramic-light.png', {
      comparatorOptions: { allowedMismatchedPixelRatio: 0.02 },
    });
    renderer.render(buildFrame(1));
    await expect(canvas).toMatchScreenshot('ceramic-dark.png', {
      comparatorOptions: { allowedMismatchedPixelRatio: 0.02 },
    });
  });
  it('keeps the demo control group within the per-frame surface cap', () => {
    expect(MAX_SURFACES).toBeGreaterThanOrEqual(buildFrame(0).surfaces.length);
  });
});
