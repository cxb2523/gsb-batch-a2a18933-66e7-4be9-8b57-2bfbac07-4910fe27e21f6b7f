// Deterministic ceramic-surface renderer (buttons + tab surfaces) on a real headless WebGL2 context.
//
// The lighting model is fully analytic: a single fragment shader evaluates rounded-box signed-distance
// fields with a surface-relative, fixed-position light anchor, an elevation-driven contact shadow and an
// explicit ceramic rim. Every visual property is a pure function of the frame description (theme, colorway,
// size, elevation), so the same description always produces the same bytes, in any order, after any number
// of switches. All GL objects are created once in the constructor; `render()` never allocates GPU resources.

import type {
  Canvas,
  WebGL2RenderingContext,
  WebGLProgram,
  WebGLShader,
  WebGLUniformLocation,
} from '@onirenaud/node-webgl';

export type Theme = 'light' | 'dark';
export type ControlSize = 'sm' | 'md' | 'lg';
export type SurfaceKind = 'button' | 'tab';

/** Maximum surfaces composited in one frame. */
export const MAX_SURFACES = 8;
/** Legal elevation levels. */
export const MAX_ELEVATION = 3;

export interface CeramicSurface {
  kind: SurfaceKind;
  size: ControlSize;
  /** 0..{@link MAX_ELEVATION}. Anything else (NaN, Infinity, out of range) is sanitized, never forwarded raw. */
  elevation: number;
  /** Tabs may be selected; selected surfaces get the accent-tinted ceramic glaze. */
  selected?: boolean;
}

export interface CeramicFrame {
  theme: Theme;
  /** Palette index; reduced modulo the number of palettes, including for negatives. */
  colorway: number;
  surfaces: CeramicSurface[];
  /**
   * Test/debug only: render the pure Gaussian highlight field instead of the shaded ceramic surface.
   * Lets a test locate the fixed light anchor directly, independent of base colour and channel clamps.
   */
  debugHighlight?: boolean;
}

export interface LayoutRect {
  /** Top-left X in canvas pixels. */
  x: number;
  /** Top-left Y in canvas pixels. */
  y: number;
  w: number;
  h: number;
  /** Corner radius in canvas pixels. */
  r: number;
}

/** Live counts of GL objects owned by a renderer. Must stay flat across repeated `render()` calls. */
export interface RendererCounters {
  programs: number;
  shaders: number;
  buffers: number;
  textures: number;
  framebuffers: number;
  renderbuffers: number;
  vertexArrays: number;
}

const VERT_SRC = `#version 300 es
// One oversized triangle covers the viewport; no vertex buffer resource is needed.
const vec2 TRIANGLE[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() {
  gl_Position = vec4(TRIANGLE[gl_VertexID], 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

const int MAX_SURFACES = ${MAX_SURFACES};

uniform vec2 uResolution;
uniform vec3 uBackground;
uniform int uCount;
uniform vec4 uRect[MAX_SURFACES];   // center x, center y, width, height (GL bottom-left pixels)
uniform vec4 uRadius[MAX_SURFACES]; // x = corner radius in pixels
uniform vec4 uBase[MAX_SURFACES];   // rgb ceramic base colour
uniform vec4 uStyle[MAX_SURFACES];  // x = light strength, y = shade strength, z = highlight falloff
uniform vec4 uEffect[MAX_SURFACES]; // x = shadow blur px, y = shadow dx, z = shadow dy, w = shadow strength
uniform int uDebugHighlight;

out vec4 fragColor;

// Rounded box SDF: negative inside, zero on the outline, positive outside, in pixels.
float sdRoundedBox(vec2 p, vec2 halfSize, float radius) {
  vec2 q = abs(p) - halfSize + radius;
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2(0.0))) - radius;
}

// Analytic anti-aliased coverage for a pixel-space SDF (one-pixel transition, no grey fringe beyond it).
float coverage(float d) {
  return clamp(0.5 - d, 0.0, 1.0);
}

// Soft box shadow: fully opaque inside the box, fading to zero across the blur radius outside it.
float shadowCoverage(float d, float blur) {
  return clamp(1.0 - d / max(blur, 1e-4), 0.0, 1.0);
}

void main() {
  vec2 frag = gl_FragCoord.xy; // bottom-left origin, pixel units
  vec3 color = uBackground;

  // Pass 1: elevation shadows, back to front. Each shadow is a blurred rounded-box offset down-right.
  for (int i = 0; i < MAX_SURFACES; i++) {
    if (i >= uCount) break;
    vec2 center = uRect[i].xy + vec2(uEffect[i].y, uEffect[i].z);
    float d = sdRoundedBox(frag - center, uRect[i].zw * 0.5, uRadius[i].x);
    float a = shadowCoverage(d, uEffect[i].x) * uEffect[i].w;
    color = mix(color, vec3(0.0), a);
  }

  // Pass 2: the ceramic surfaces themselves, back to front.
  for (int i = 0; i < MAX_SURFACES; i++) {
    if (i >= uCount) break;
    vec2 halfSize = uRect[i].zw * 0.5;
    vec2 center = uRect[i].xy;
    float d = sdRoundedBox(frag - center, halfSize, uRadius[i].x);
    float c = coverage(d);
    if (c <= 0.0) continue;

    // Normalised surface-relative coordinates. The light anchor is a constant here, so the highlight
    // can never jump when the canvas, control size or elevation changes.
    vec2 uv = clamp((frag - center) / halfSize, vec2(-1.0), vec2(1.0));
    // Layout convention (top row first): uvTop.y is -1 at the top edge and +1 at the bottom edge, matching
    // the framebuffer rows this environment's readback exposes. Deriving it here keeps every lighting
    // term independent of any driver-specific gl_FragCoord orientation.
    vec2 uvTop = vec2(uv.x, -uv.y);
    // The light anchor is a constant, so the highlight can never jump when the canvas, size or elevation
    // changes. It sits in the upper-left of the surface.
    vec2 lightPos = vec2(-0.42, -0.55);
    float dist2 = dot(uvTop - lightPos, uvTop - lightPos);
    float highlight = exp(-dist2 / max(uStyle[i].z, 1e-4)) * uStyle[i].x;
    // A multiplicative vertical light factor: 1 at the top edge, falling below 1 toward the bottom edge.
    // Multiplication (not addition) keeps near-white ceramic bases from washing out to flat white and
    // guarantees the lower half is always darker than the lit upper half, in every theme and colorway.
    float topFactor = clamp(0.5 - 0.5 * uvTop.y, 0.0, 1.0); // 1 top edge, 0 bottom edge
    float lightFactor = 1.0 + topFactor * uStyle[i].x * 0.35 - (1.0 - topFactor) * uStyle[i].y;

    // Explicit ceramic rim: a defined brighter top lip and darker bottom lip, so edges never read as
    // a flat grey fringe and stay consistent across themes and sizes.
    float rimTop = smoothstep(0.72, 1.0, -uvTop.y) * 0.1;
    float rimBottom = smoothstep(0.72, 1.0, uvTop.y) * 0.1;

    vec3 shaded = uBase[i].rgb * clamp(lightFactor, 0.0, 1.25)
      + vec3(highlight + rimTop - rimBottom);
    if (uDebugHighlight == 1) {
      // Output the raw highlight field as a greyscale value for direct light-anchor measurement.
      shaded = vec3(clamp(highlight / max(uStyle[i].x, 1e-4), 0.0, 1.0));
    }
    color = mix(color, clamp(shaded, 0.0, 1.0), c);
  }

  fragColor = vec4(color, 1.0);
}
`;

/** Per-size geometry. Widths are chosen so two large surfaces fit a 256px canvas with fixed gutters. */
export const SIZES: Record<ControlSize, { w: number; h: number; r: number }> = {
  sm: { w: 80, h: 30, r: 9 },
  md: { w: 96, h: 38, r: 11 },
  lg: { w: 110, h: 46, r: 14 },
};

const PALETTE_COUNT = 3;
const LIGHT_BASE: ReadonlyArray<readonly [number, number, number]> = [
  [0.93, 0.94, 0.96], // porcelain white
  [0.85, 0.9, 0.97], // cool blue-white
  [0.97, 0.9, 0.87], // warm ivory
];
const DARK_BASE: ReadonlyArray<readonly [number, number, number]> = [
  [0.2, 0.22, 0.27], // graphite
  [0.15, 0.2, 0.29], // deep slate blue
  [0.27, 0.21, 0.2], // smoked clay
];
const ACCENT: readonly [number, number, number] = [0.26, 0.5, 0.96];

export const BACKGROUND: Record<Theme, readonly [number, number, number]> = {
  light: [0.97, 0.97, 0.98],
  dark: [0.105, 0.11, 0.13],
};

/**
 * Coerces any incoming elevation to a legal integer level. Non-finite values (NaN, +/-Infinity) map to
 * level 0; fractional values round to the nearest level; out-of-range values clamp. The GL pipeline only
 * ever sees a value in 0..{@link MAX_ELEVATION}.
 */
export function sanitizeElevation(input: number): number {
  if (!Number.isFinite(input)) return 0;
  return Math.min(MAX_ELEVATION, Math.max(0, Math.round(input)));
}

/** Reduces an arbitrary colorway index, including negatives, to a legal palette index. */
export function sanitizeColorway(input: number): number {
  if (!Number.isFinite(input)) return 0;
  return ((Math.trunc(input) % PALETTE_COUNT) + PALETTE_COUNT) % PALETTE_COUNT;
}

/**
 * Pure two-pass flow layout: up to two surfaces per row, horizontally centered as a row and vertically
 * distributed across the canvas. Same-size pairs keep identical rows; the output depends only on inputs.
 */
export function layoutSurfaces(surfaces: ReadonlyArray<CeramicSurface>, width: number, height: number): LayoutRect[] {
  const marginY = 16;
  const gapX = 12;
  const rows: CeramicSurface[][] = [];
  for (let i = 0; i < surfaces.length; i += 2) rows.push(surfaces.slice(i, i + 2));
  const rowHeights = rows.map((row) => Math.max(...row.map((s) => SIZES[s.size].h)));
  const totalHeight = rowHeights.reduce((sum, h) => sum + h, 0);
  const gapY = rows.length > 1 ? (height - 2 * marginY - totalHeight) / (rows.length - 1) : 0;

  const rects: LayoutRect[] = [];
  let y = marginY;
  rows.forEach((row, rowIndex) => {
    const rowWidth = row.reduce((sum, s) => sum + SIZES[s.size].w, 0) + gapX * (row.length - 1);
    let x = (width - rowWidth) / 2;
    const rowHeight = rowHeights[rowIndex]!;
    for (const surface of row) {
      const dims = SIZES[surface.size];
      rects.push({ x, y: y + (rowHeight - dims.h) / 2, w: dims.w, h: dims.h, r: dims.r });
      x += dims.w + gapX;
    }
    y += rowHeight + gapY;
  });
  return rects;
}

interface SurfaceStyle {
  base: [number, number, number];
  lightStrength: number;
  shadeStrength: number;
  highlightFalloff: number;
  shadowBlur: number;
  shadowDx: number;
  shadowDy: number;
  shadowStrength: number;
}

/** Pure style derivation: theme + colorway + kind + size + sanitized elevation in, fixed lighting numbers out. */
export function buildStyle(frame: Readonly<CeramicFrame>, surface: Readonly<CeramicSurface>): SurfaceStyle {
  const elevation = sanitizeElevation(surface.elevation);
  const palette = sanitizeColorway(frame.colorway);
  const bases = frame.theme === 'light' ? LIGHT_BASE : DARK_BASE;
  const base3 = bases[palette]!;
  let base: [number, number, number] = [base3[0], base3[1], base3[2]];
  if (surface.kind === 'tab' && surface.selected) {
    const mix = frame.theme === 'light' ? 0.22 : 0.4;
    base = [
      base[0] + (ACCENT[0] - base[0]) * mix,
      base[1] + (ACCENT[1] - base[1]) * mix,
      base[2] + (ACCENT[2] - base[2]) * mix,
    ];
  }

  const light = frame.theme === 'light';
  const lightStrength = (light ? 0.16 : 0.12) + 0.02 * elevation;
  const shadeStrength = (light ? 0.1 : 0.16) + 0.03 * elevation;
  const highlightFalloff = light ? 0.5 : 0.62;
  // Shadow footprint grows with elevation only; the size enters through the SDF rect itself.
  const shadowBlur = 3 + 4 * elevation;
  const shadowDx = 1 + 2.5 * elevation;
  const shadowDy = 2 + 3.5 * elevation;
  const shadowStrength = Math.min(0.75, (light ? 0.2 : 0.32) + (light ? 0.12 : 0.11) * elevation);
  return {
    base,
    lightStrength,
    shadeStrength,
    highlightFalloff,
    shadowBlur,
    shadowDx,
    shadowDy,
    shadowStrength,
  };
}

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string): WebGLShader => {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('WebGL2 createShader returned null');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`ceramic shader compile failed: ${log ?? 'unknown error'}`);
  }
  return shader;
};

/**
 * Wraps every GL object create/delete pair on the context so the renderer can report live object counts.
 * The wrappers are installed once and delegate to the native methods; they only adjust a counter, so the
 * resource-stability test measures the driver's real object lifetime rather than a hard-coded constant.
 * Each wrapper keeps the native method's exact signature.
 */
const instrumentContext = (gl: WebGL2RenderingContext, counters: RendererCounters): void => {
  const createShader = gl.createShader.bind(gl);
  gl.createShader = (type: number) => {
    const object = createShader(type);
    if (object) counters.shaders += 1;
    return object;
  };
  const deleteShader = gl.deleteShader.bind(gl);
  gl.deleteShader = (shader) => {
    if (shader && counters.shaders > 0) counters.shaders -= 1;
    deleteShader(shader);
  };

  const createProgram = gl.createProgram.bind(gl);
  gl.createProgram = () => {
    const object = createProgram();
    if (object) counters.programs += 1;
    return object;
  };
  const deleteProgram = gl.deleteProgram.bind(gl);
  gl.deleteProgram = (program) => {
    if (program && counters.programs > 0) counters.programs -= 1;
    deleteProgram(program);
  };

  const createBuffer = gl.createBuffer.bind(gl);
  gl.createBuffer = () => {
    const object = createBuffer();
    if (object) counters.buffers += 1;
    return object;
  };
  const deleteBuffer = gl.deleteBuffer.bind(gl);
  gl.deleteBuffer = (buffer) => {
    if (buffer && counters.buffers > 0) counters.buffers -= 1;
    deleteBuffer(buffer);
  };

  const createTexture = gl.createTexture.bind(gl);
  gl.createTexture = () => {
    const object = createTexture();
    if (object) counters.textures += 1;
    return object;
  };
  const deleteTexture = gl.deleteTexture.bind(gl);
  gl.deleteTexture = (texture) => {
    if (texture && counters.textures > 0) counters.textures -= 1;
    deleteTexture(texture);
  };

  const createFramebuffer = gl.createFramebuffer.bind(gl);
  gl.createFramebuffer = () => {
    const object = createFramebuffer();
    if (object) counters.framebuffers += 1;
    return object;
  };
  const deleteFramebuffer = gl.deleteFramebuffer.bind(gl);
  gl.deleteFramebuffer = (framebuffer) => {
    if (framebuffer && counters.framebuffers > 0) counters.framebuffers -= 1;
    deleteFramebuffer(framebuffer);
  };

  const createRenderbuffer = gl.createRenderbuffer.bind(gl);
  gl.createRenderbuffer = () => {
    const object = createRenderbuffer();
    if (object) counters.renderbuffers += 1;
    return object;
  };
  const deleteRenderbuffer = gl.deleteRenderbuffer.bind(gl);
  gl.deleteRenderbuffer = (renderbuffer) => {
    if (renderbuffer && counters.renderbuffers > 0) counters.renderbuffers -= 1;
    deleteRenderbuffer(renderbuffer);
  };

  const createVertexArray = gl.createVertexArray.bind(gl);
  gl.createVertexArray = () => {
    const object = createVertexArray();
    if (object) counters.vertexArrays += 1;
    return object;
  };
  const deleteVertexArray = gl.deleteVertexArray.bind(gl);
  gl.deleteVertexArray = (vertexArray) => {
    if (vertexArray && counters.vertexArrays > 0) counters.vertexArrays -= 1;
    deleteVertexArray(vertexArray);
  };
};

/**
 * Owns one WebGL2 program and renders {@link CeramicFrame}s. The constructor is the only place GL objects
 * are created; {@link render} reuses the program and pre-allocated uniform scratch buffers, and
 * {@link dispose} releases everything exactly once.
 */
export class CeramicRenderer {
  private readonly canvas: Canvas;
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vertexShader: WebGLShader;
  private readonly fragmentShader: WebGLShader;
  private readonly countersValue: RendererCounters = {
    programs: 0,
    shaders: 0,
    buffers: 0,
    textures: 0,
    framebuffers: 0,
    renderbuffers: 0,
    vertexArrays: 0,
  };
  private readonly locations: {
    rect: (WebGLUniformLocation | null)[];
    radius: (WebGLUniformLocation | null)[];
    base: (WebGLUniformLocation | null)[];
    style: (WebGLUniformLocation | null)[];
    effect: (WebGLUniformLocation | null)[];
  };
  private readonly scratch = {
    rect: new Float32Array(MAX_SURFACES * 4),
    radius: new Float32Array(MAX_SURFACES * 4),
    base: new Float32Array(MAX_SURFACES * 4),
    style: new Float32Array(MAX_SURFACES * 4),
    effect: new Float32Array(MAX_SURFACES * 4),
  };
  private width = 0;
  private height = 0;
  private disposed = false;

  constructor(canvas: Canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 is not available in this environment');
    this.canvas = canvas;
    this.gl = gl;
    instrumentContext(gl, this.countersValue);

    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const program = gl.createProgram();
    if (!program) throw new Error('WebGL2 createProgram returned null');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      throw new Error(`ceramic program link failed: ${log ?? 'unknown error'}`);
    }
    this.program = program;
    this.vertexShader = vertex;
    this.fragmentShader = fragment;
    const arrayLocations = (name: string) =>
      Array.from({ length: MAX_SURFACES }, (_, i) => gl.getUniformLocation(program, `${name}[${i}]`));
    this.locations = {
      rect: arrayLocations('uRect'),
      radius: arrayLocations('uRadius'),
      base: arrayLocations('uBase'),
      style: arrayLocations('uStyle'),
      effect: arrayLocations('uEffect'),
    };
  }

  /** Current GL object counts; identical before the first and after the Nth render. */
  getCounters(): RendererCounters {
    return { ...this.countersValue };
  }

  /** Renders a frame. Pure with respect to prior frames: state is set explicitly, no GL state is inherited. */
  render(frame: Readonly<CeramicFrame>): void {
    if (this.disposed) throw new Error('renderer has been disposed');
    const gl = this.gl;
    const { canvas } = this;
    if (canvas.width !== this.width || canvas.height !== this.height) {
      this.width = canvas.width;
      this.height = canvas.height;
    }
    const { width, height } = this;
    const count = Math.min(MAX_SURFACES, frame.surfaces.length);
    const rects = layoutSurfaces(frame.surfaces.slice(0, count), width, height);

    const { rect, radius, base, style, effect } = this.scratch;
    for (let i = 0; i < count; i++) {
      const surface = frame.surfaces[i]!;
      const layout = rects[i]!;
      const s = buildStyle(frame, surface);
      const o = i * 4;
      // Convert top-left layout rects to GL bottom-left centered rects.
      rect[o] = layout.x + layout.w / 2;
      rect[o + 1] = height - (layout.y + layout.h / 2);
      rect[o + 2] = layout.w;
      rect[o + 3] = layout.h;
      radius[o] = layout.r;
      base[o] = s.base[0];
      base[o + 1] = s.base[1];
      base[o + 2] = s.base[2];
      base[o + 3] = 1;
      style[o] = s.lightStrength;
      style[o + 1] = s.shadeStrength;
      style[o + 2] = s.highlightFalloff;
      style[o + 3] = 0;
      effect[o] = s.shadowBlur;
      effect[o + 1] = s.shadowDx;
      effect[o + 2] = s.shadowDy;
      effect[o + 3] = s.shadowStrength;
    }

    // Explicit fixed state every frame: nothing is inherited from a previous render, so repeated theme and
    // size switches cannot leave blending, scissor or bound objects behind.
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.depthMask(false);
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const bg = BACKGROUND[frame.theme];
    gl.uniform2f(gl.getUniformLocation(this.program, 'uResolution'), width, height);
    gl.uniform3f(gl.getUniformLocation(this.program, 'uBackground'), bg[0], bg[1], bg[2]);
    gl.uniform1i(gl.getUniformLocation(this.program, 'uCount'), count);
    gl.uniform1i(gl.getUniformLocation(this.program, 'uDebugHighlight'), frame.debugHighlight ? 1 : 0);
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      gl.uniform4fv(this.locations.rect[i]!, rect.subarray(o, o + 4));
      gl.uniform4fv(this.locations.radius[i]!, radius.subarray(o, o + 4));
      gl.uniform4fv(this.locations.base[i]!, base.subarray(o, o + 4));
      gl.uniform4fv(this.locations.style[i]!, style.subarray(o, o + 4));
      gl.uniform4fv(this.locations.effect[i]!, effect.subarray(o, o + 4));
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const error = gl.getError();
    if (error !== gl.NO_ERROR) throw new Error(`WebGL error after ceramic render: 0x${error.toString(16)}`);
  }

  /** Reads the framebuffer back as RGBA8, GL bottom-left row order. */
  readPixelsGL(): Uint8Array {
    if (this.disposed) throw new Error('renderer has been disposed');
    const { width, height } = this;
    const pixels = new Uint8Array(width * height * 4);
    this.gl.readPixels(0, 0, width, height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels);
    const error = this.gl.getError();
    if (error !== this.gl.NO_ERROR) throw new Error(`WebGL error after readPixels: 0x${error.toString(16)}`);
    return pixels;
  }

  /** Reads the framebuffer back flipped to top-left row order, matching the layout coordinates. */
  readPixelsTopDown(): Uint8Array {
    const glPixels = this.readPixelsGL();
    const { width, height } = this;
    const out = new Uint8Array(glPixels.length);
    const rowBytes = width * 4;
    for (let y = 0; y < height; y++) {
      const src = (height - 1 - y) * rowBytes;
      out.set(glPixels.subarray(src, src + rowBytes), y * rowBytes);
    }
    return out;
  }

  /** Releases every GL object this renderer owns and marks it unusable. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    // The shaders are reference-counted by the program; deleting both decrements the instrumented counts.
    gl.deleteShader(this.vertexShader);
    gl.deleteShader(this.fragmentShader);
    gl.deleteProgram(this.program);
  }
}
