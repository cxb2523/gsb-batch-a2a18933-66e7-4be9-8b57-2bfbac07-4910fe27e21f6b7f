/**
 * Alignment / coalescing / export / stability probe for the whiteboard.
 *
 * Drives the real dev server with Playwright Chromium and measures:
 *  - painted overlay geometry (instrumented roundRect calls) vs the camera
 *    transform / item model (A1, A2)
 *  - raster handle centers detected from the actual canvas pixels
 *  - hovered-handle growth keeping the center fixed
 *  - the three export paths (current view / full board / area) and their
 *    overlay alignment vs the screen
 *  - coalescing: 10 draw() requests in one frame -> exactly one render (A4)
 *  - 20 zoom/pan/export rounds: error per round, draw count, canvas/DOM and
 *    heap growth (A5)
 *
 * Usage: node probe/align-probe.mjs [label]
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LABEL = process.argv[2] || "run";
const PORT = process.env.PROBE_PORT || "5179";
const BASE = `http://localhost:${PORT}/app.html`;
const OUT_DIR = path.join(__dirname, "reports");
fs.mkdirSync(OUT_DIR, { recursive: true });

const results = [];
function check(id, name, ok, detail, metrics = {}) {
  results.push({ id, name, ok: !!ok, detail, ...metrics });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`[${tag}] ${id} ${name} :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function frameWait(page, frames = 3) {
  await page.evaluate((n) => new Promise((resolve) => {
    let left = n;
    const tick = () => { if (--left <= 0) resolve(); else requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }), frames);
  await sleep(30);
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

const launchOpts = {
  headless: true,
  args: ["--js-flags=--expose-gc", "--disable-features=Translate"],
};
if (process.env.PROBE_CHANNEL) launchOpts.channel = process.env.PROBE_CHANNEL;
const browser = await chromium.launch(launchOpts);
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
});
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String((e && e.message) || e)));
page.on("console", (m) => {
  if (m.type() === "error") pageErrors.push("console.error: " + m.text());
});

// ---- Instrumentation installed before any measured render -----------------
await page.addInitScript(() => {
  window.__probe = { rr: [], clear: 0, raf: 0, canvasCreated: 0 };
  const RR = CanvasRenderingContext2D.prototype.roundRect;
  CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h, r) {
    window.__probe.rr.push({ x, y, w, h, cw: this.canvas ? this.canvas.width : -1 });
    return RR.call(this, x, y, w, h, r);
  };
  const CL = CanvasRenderingContext2D.prototype.clearRect;
  CanvasRenderingContext2D.prototype.clearRect = function (...a) {
    window.__probe.clear++;
    return CL.apply(this, a);
  };
  const RAF = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => {
    window.__probe.raf++;
    return RAF((t) => { try { cb(t); } catch (e) { window.__probe.rafError = String(e); throw e; } });
  };
  const CreateEl = document.createElement.bind(document);
  document.createElement = function (tag) {
    const el = CreateEl(tag);
    if (String(tag).toLowerCase() === "canvas") window.__probe.canvasCreated++;
    return el;
  };
});

await page.goto(BASE, { waitUntil: "load" });
await page.waitForFunction(() => !!customElements.get("simple-whiteboard"), { timeout: 30000 });
await page.waitForFunction(
  () => document.getElementById("app")?.shadowRoot?.querySelectorAll(".tools button").length === 12,
  { timeout: 30000 }
);
await frameWait(page, 5);

// ---- Page-side helpers ------------------------------------------------------
const RECT_DATA_NEAR = {
  x1: -150, y1: -100, x2: 150, y2: 100,
  options: { stroke: "#000000", strokeWidth: 4, fill: "transparent" },
};
const RECT_DATA_FAR = {
  x1: 2900, y1: -2100, x2: 3200, y2: -1900,
  options: { stroke: "#000000", strokeWidth: 4, fill: "transparent" },
};

const setupRect = async (which = "near") => {
  const payload = which === "far"
    ? { id: "probe-far-rect", data: RECT_DATA_FAR }
    : { id: "probe-rect", data: RECT_DATA_NEAR };
  await page.evaluate((payload) => {
    const app = document.getElementById("app");
    app.clear();
    const c = app.getCoordsContext();
    c.setZoom(1);
    c.setCoords(0, 0);
    const item = app.importItem({ id: payload.id, type: "rect", data: payload.data });
    if (!item) throw new Error("importItem returned null");
    app.setSelectedItemId(payload.id);
    app.setHoveredResizeHandle(null);
    app.renderer.flush();
  }, payload);
  await frameWait(page, 3);
};

const setCamera = async (zoom, panX, panY, flush = true) => {
  await page.evaluate(({ zoom, panX, panY, flush }) => {
    const app = document.getElementById("app");
    const c = app.getCoordsContext();
    c.setZoom(zoom);
    c.setCoords(panX, panY);
    if (flush) app.renderer.flush(); else app.draw();
  }, { zoom, panX, panY, flush });
  await frameWait(page, 2);
};

const collectAfterDraw = async () => {
  await page.evaluate(() => { window.__probe.rr.length = 0; window.__probe.clear = 0; });
  await page.evaluate(() => document.getElementById("app").draw());
  await frameWait(page, 3);
  return await page.evaluate(() => {
    const app = document.getElementById("app");
    const canvas = app.shadowRoot.querySelector("canvas");
    const c = app.getCoordsContext();
    const item = app.getSelectedItem();
    const handles = item.getResizeHandles().map((h) => ({
      name: h.name, x: h.x, y: h.y, screen: c.convertToCanvas(h.x, h.y),
    }));
    const box = item.getBoundingBox();
    return {
      canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight },
      camera: { zoom: c.getZoom(), pan: c.getCoords(), offset: c.getOffset() },
      handles,
      box: {
        x: box.x, y: box.y, width: box.width, height: box.height,
        tl: c.convertToCanvas(box.x, box.y),
        br: c.convertToCanvas(box.x + box.width, box.y + box.height),
      },
      rr: window.__probe.rr.slice(),
      clearCount: window.__probe.clear,
    };
  });
};

/** Pixel analyzer running inside the page; returns raw detections. */
const pixelAnalyze = async (target, expected) => page.evaluate(({ target, expected }) => {
  const canvas = target === "main"
    ? document.getElementById("app").shadowRoot.querySelector("canvas")
    : window.__probeCanvas;
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const data = ctx.getImageData(0, 0, W, H).data;
  const isAccent = (r, g, b, a) => a > 120 && b > 110 && b - r > 45 && r < 130 && g > 45 && g < 160;
  // Opaque white = the handle fill (the board background is CSS-only and is
  // not part of the canvas bitmap; export canvases stay transparent until the
  // download helper composites them onto white).
  const isWhite = (r, g, b, a) => a > 200 && r > 246 && g > 246 && b > 246;

  const analyzeHandle = (p) => {
    const onScreen = p.x > -14 && p.y > -14 && p.x < W + 14 && p.y < H + 14;
    // A handle whose square would be clipped by the canvas edge cannot be
    // measured by centroid; geometry (instrumented) still covers it.
    const fullyVisible = p.x >= 8 && p.y >= 8 && p.x <= W - 8 && p.y <= H - 8;
    const R = 13;
    const x0 = Math.max(0, Math.floor(p.x - R)), x1 = Math.min(W - 1, Math.ceil(p.x + R));
    const y0 = Math.max(0, Math.floor(p.y - R)), y1 = Math.min(H - 1, Math.ceil(p.y + R));
    let sx = 0, sy = 0, n = 0;
    let wx = 0, wy = 0, wn = 0;
    let best = null;
    if (x1 >= x0 && y1 >= y0) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const i = (y * W + x) * 4;
          const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
          if (isAccent(r, g, b, a)) { sx += x; sy += y; n++; }
          if (isWhite(r, g, b, a)) { wx += x; wy += y; wn++; }
        }
      }
      for (let cy = Math.round(p.y) - 3; cy <= Math.round(p.y) + 3; cy++) {
        for (let cx = Math.round(p.x) - 3; cx <= Math.round(p.x) + 3; cx++) {
          let score = 0;
          for (let t = -6; t <= 6; t++) {
            const pts = [[cx + t, cy - 5], [cx + t, cy + 5], [cx - 5, cy + t], [cx + 5, cy + t]];
            for (const [px, py] of pts) {
              if (px < 0 || py < 0 || px >= W || py >= H) continue;
              const i = (py * W + px) * 4;
              if (isAccent(data[i], data[i + 1], data[i + 2], data[i + 3])) score++;
            }
          }
          if (!best || score > best.score) best = { x: cx, y: cy, score };
        }
      }
    }
    return {
      expected: p, onScreen, fullyVisible,
      centroid: n ? { x: sx / n, y: sy / n, n } : null,
      whiteCentroid: wn ? { x: wx / wn, y: wy / wn, n: wn } : null,
      ring: best,
    };
  };

  const handlePixels = expected.map((p) => analyzeHandle(p));
  return { handlePixels, W, H };
}, { target, expected });

/** Convert raw pixel detections into per-handle errors. */
const pixelErrors = async (target, expected) => {
  const px = await pixelAnalyze(target, expected);
  return px.handlePixels.map((h) => {
    const whiteError = h.whiteCentroid ? dist(h.whiteCentroid, h.expected) : null;
    const centroidError = h.centroid ? dist(h.centroid, h.expected) : null;
    const ringError = h.ring ? dist({ x: h.ring.x, y: h.ring.y }, h.expected) : null;
    const candidates = [whiteError, ringError, centroidError].filter((v) => v != null);
    return {
      expected: h.expected,
      onScreen: h.onScreen,
      fullyVisible: h.fullyVisible,
      whiteError, centroidError, ringError,
      bestError: candidates.length ? Math.min(...candidates) : null,
      whiteCentroid: h.whiteCentroid, centroid: h.centroid, ring: h.ring,
    };
  });
};

const instrumentedHandleErrors = (state) => {
  const small = state.rr.filter((r) => r.w <= 20 && r.h <= 20 && r.cw === state.canvas.width);
  const errors = [];
  for (const h of state.handles) {
    let best = null;
    for (const r of small) {
      const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
      const d = dist(c, h.screen);
      if (!best || d < best.d) best = { d, c, r };
    }
    errors.push({ name: h.name, expected: h.screen, painted: best?.c || null, error: best?.d ?? Infinity, size: best ? [best.r.w, best.r.h] : null });
  }
  const large = state.rr.filter((r) => r.w > 100 && r.h > 100 && r.cw === state.canvas.width);
  return { errors, smallCount: small.length, largeBoxes: large };
};

// ===========================================================================
// Scenario 1+2: alignment across zoom levels and pan positions (A1, A2)
// ===========================================================================
await setupRect("near");

const matrix = [
  { zoom: 2, panX: 0, panY: 0, label: "A1 zoom=2 pan=0" },
  { zoom: 1, panX: 0, panY: 0, label: "zoom=1 pan=0" },
  { zoom: 0.5, panX: 0, panY: 0, label: "zoom=0.5 pan=0" },
  { zoom: 0.25, panX: 0, panY: 0, label: "zoom=0.25 pan=0" },
  { zoom: 3, panX: 0, panY: 0, label: "zoom=3 pan=0 (corners near edges)" },
  { zoom: 4, panX: 0, panY: 0, label: "zoom=4 pan=0 (corners off-edge)" },
  { zoom: 2, panX: -3000, panY: 2000, label: "far pan values, item off-screen" },
  { zoom: 2.5, panX: 12345.67, panY: -9876.5, label: "very far fractional pan" },
];

const alignmentRows = [];
let worstInstr = 0, worstPixel = 0;
for (const m of matrix) {
  await setCamera(m.zoom, m.panX, m.panY);
  const state = await collectAfterDraw();
  const instr = instrumentedHandleErrors(state);
  const expected = state.handles.map((h) => h.screen);
  const pix = await pixelErrors("main", expected);
  const maxInstr = Math.max(...instr.errors.map((e) => e.error));
  const visiblePix = pix.filter((p) => p.fullyVisible);
  const maxPixel = visiblePix.length
    ? Math.max(...visiblePix.map((e) => e.bestError ?? Infinity))
    : null;
  worstInstr = Math.max(worstInstr, maxInstr);
  if (maxPixel != null && Number.isFinite(maxPixel)) worstPixel = Math.max(worstPixel, maxPixel);
  const row = {
    label: m.label, zoom: m.zoom, pan: state.camera.pan, canvas: state.canvas, offset: state.camera.offset,
    instrErrors: instr.errors.map((e) => ({ name: e.name, error: +e.error.toFixed(3), size: e.size })),
    maxInstrError: +maxInstr.toFixed(3),
    pixelErrors: pix.map((e) => ({ onScreen: e.onScreen, fullyVisible: e.fullyVisible, white: e.whiteError == null ? null : +e.whiteError.toFixed(2), ring: e.ringError == null ? null : +e.ringError.toFixed(2), centroid: e.centroidError == null ? null : +e.centroidError.toFixed(2) })),
    maxPixelError: maxPixel == null ? null : +maxPixel.toFixed(2),
    box: { tl: state.box.tl, br: state.box.br, largeBox: instr.largeBoxes.map((r) => ({ x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.w.toFixed(2), h: +r.h.toFixed(2) })) },
  };
  alignmentRows.push(row);
  console.log(`\n--- ${m.label} ---`);
  console.log(JSON.stringify(row, null, 1));
}

check("A1", "zoom matrix: painted handle centers within 1px of model corners",
  worstInstr <= 1.0, `worst instrumented error ${worstInstr.toFixed(3)}px across ${matrix.length} states`,
  { worstInstr, rows: alignmentRows });
check("PIXEL", "on-screen raster handle centers within 1.5px of model corners",
  worstPixel <= 1.5, `worst pixel error ${worstPixel.toFixed(2)}px`, { worstPixel });

// A2 proper: large pan VALUES with the item located far from the world origin
// so it stays on screen — the exact "pan far from origin then select" case.
await setupRect("far");
await setCamera(1, -3000, 2000);
{
  const state = await collectAfterDraw();
  const instr = instrumentedHandleErrors(state);
  const expected = state.handles.map((h) => h.screen);
  const pix = await pixelErrors("main", expected);
  const maxInstr = Math.max(...instr.errors.map((e) => e.error));
  const maxPix = Math.max(...pix.map((e) => e.bestError ?? Infinity));
  console.log("\n--- A2 far-world item + far pan ---");
  console.log(JSON.stringify({ state: { camera: state.camera, handles: state.handles, canvas: state.canvas }, instr: instr.errors, pix }, null, 1));
  check("A2", "pan (-3000,2000) with far-origin item: frame+handles stay aligned (<=1px)",
    maxInstr <= 1.0 && maxPix <= 1.0 && pix.every((p) => p.fullyVisible),
    `instr=${maxInstr.toFixed(3)}px pixel=${maxPix.toFixed(2)}px`, { maxInstr, maxPix });
}

// Box hug invariant on the on-screen, comfortably-framed states.
await setupRect("near");
const boxStates = [
  { zoom: 1, panX: 0, panY: 0 },
  { zoom: 2, panX: 0, panY: 0 },
  { zoom: 0.5, panX: 0, panY: 0 },
  { zoom: 2, panX: -3000, panY: 2000 }, // near item off-screen: call geometry still exact
];
let boxOk = true; const boxDetails = [];
for (const m of boxStates) {
  await setCamera(m.zoom, m.panX, m.panY);
  const state = await collectAfterDraw();
  const instr = instrumentedHandleErrors(state);
  const lb = instr.largeBoxes[0];
  if (!lb) { boxOk = false; boxDetails.push(`zoom=${m.zoom} pan=${m.panX},${m.panY}: no box`); continue; }
  // Exact mapped bbox plus the 4px padding the frame is specified with.
  const expL = state.box.tl.x - 4, expT = state.box.tl.y - 4;
  const expR = state.box.br.x + 4, expB = state.box.br.y + 4;
  const err = Math.max(Math.abs(lb.x - expL), Math.abs(lb.y - expT), Math.abs(lb.x + lb.w - expR), Math.abs(lb.y + lb.h - expB));
  boxDetails.push(`z=${m.zoom} pan=${m.panX},${m.panY}: edgeErr=${err.toFixed(3)}`);
  if (err > 0.01) boxOk = false; // exact geometry now: no rounding bias
}
check("BOX", "selection frame is the exact padded mapped rect at every camera",
  boxOk, boxDetails.join("; "));

// ===========================================================================
// Hover growth must not move the handle center
// ===========================================================================
await setCamera(2, 0, 0);
for (const handleName of ["point-1", "point-2"]) {
  await page.evaluate((name) => document.getElementById("app").setHoveredResizeHandle(name), handleName);
  await frameWait(page, 3);
  const stateHover = await collectAfterDraw();
  const hoverInstr = instrumentedHandleErrors(stateHover);
  await page.evaluate(() => document.getElementById("app").setHoveredResizeHandle(null));
  await frameWait(page, 2);
  const stateIdle = await collectAfterDraw();
  const idleInstr = instrumentedHandleErrors(stateIdle);
  const hh = hoverInstr.errors.find((e) => e.name === handleName);
  const ih = idleInstr.errors.find((e) => e.name === handleName);
  const centerShift = hh.painted && ih.painted ? dist(hh.painted, ih.painted) : Infinity;
  const grew = hh.size && ih.size ? (hh.size[0] > ih.size[0] && hh.size[1] > ih.size[1]) : false;
  const hoverResult = { handleName, idleSize: ih.size, hoverSize: hh.size, centerShift: +centerShift.toFixed(4), grew, hoverError: +hh.error.toFixed(4) };
  check(`HOVER-${handleName}`, "hovered handle grows symmetrically; center stays fixed on corner",
    centerShift <= 1e-6 && grew && hh.error <= 1.0, JSON.stringify(hoverResult), hoverResult);
}

// ===========================================================================
// A4: 10 draw() requests in one frame -> exactly one actual render
// ===========================================================================
await page.evaluate(() => { window.__probe.rr.length = 0; window.__probe.clear = 0; });
await page.evaluate(() => { for (let i = 0; i < 10; i++) document.getElementById("app").draw(); });
await frameWait(page, 4);
const a4 = await page.evaluate(() => ({ clear: window.__probe.clear, rr: window.__probe.rr.length, renderCount: document.getElementById("app").renderer.getRenderCount() }));
check("A4", "10 synchronous draw() requests coalesce into exactly one render (one clearRect)",
  a4.clear === 1, JSON.stringify(a4), a4);

await page.evaluate(() => { window.__probe.clear = 0; });
await page.evaluate(() => { for (let i = 0; i < 10; i++) document.getElementById("app").draw(); });
await frameWait(page, 4);
const a4b = await page.evaluate(() => window.__probe.clear);
check("A4b", "a second same-frame burst still produces exactly one render", a4b === 1, `clear=${a4b}`);

// ===========================================================================
// A3: current-view export must match the screen overlay positions
// ===========================================================================
await setCamera(2, 0, 0);
await page.evaluate(() => document.getElementById("app").setHoveredResizeHandle(null));
await frameWait(page, 2);
const screenState = await collectAfterDraw();
const screenExpected = screenState.handles.map((h) => h.screen);

const currentExport = await page.evaluate(async () => {
  const app = document.getElementById("app");
  app.renderer.flush();
  const canvas = app.shadowRoot.querySelector("canvas");
  const url = canvas.toDataURL("image/png");
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const off = document.createElement("canvas");
  off.width = img.naturalWidth; off.height = img.naturalHeight;
  off.getContext("2d").drawImage(img, 0, 0);
  window.__probeCanvas = off;
  return { width: off.width, height: off.height, urlLen: url.length };
});
const currentPix = await pixelErrors("probeCanvas", screenExpected);
const currentMax = Math.max(...currentPix.map((e) => e.bestError ?? Infinity));
check("A3", "current-view PNG handles match screen positions (<=1px raster)",
  currentMax <= 1.0 && currentPix.every((e) => e.fullyVisible),
  `max raster error ${currentMax.toFixed(2)}px`, { currentPix, dims: [currentExport.width, currentExport.height] });

const downloadResult = await (async () => {
  const menu = page.locator("simple-whiteboard-menu");
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 20000 }),
    (async () => {
      await menu.locator(".menu-button").click();
      await menu.locator(".menu-item", { hasText: "Export" }).first().hover();
      await menu.locator(".submenu-item", { hasText: "Current view" }).click();
    })(),
  ]);
  const p = await download.path();
  const buf = fs.readFileSync(p);
  return { file: download.suggestedFilename(), bytes: buf.length, isPng: buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 };
})();
check("A3-DL", "menu 'Current view' produces a valid PNG download",
  downloadResult.isPng && downloadResult.bytes > 1000, JSON.stringify(downloadResult), downloadResult);

// ===========================================================================
// Full-board and area exports: aligned selection box + handles in the export
// coordinate system (shared mapping).
// ===========================================================================
const exportRegionCheck = async (kind) => {
  const info = await page.evaluate((kind) => {
    const app = document.getElementById("app");
    const exporter = app.exporter;
    let region, scale;
    if (kind === "full") {
      const bbox = exporter.getItemsBoundingBox();
      scale = Math.min(2, 4096 / Math.max(bbox.width, bbox.height || 1));
      const padding = 24;
      region = { x: bbox.x - padding, y: bbox.y - padding, width: bbox.width + padding * 2, height: bbox.height + padding * 2 };
    } else {
      const box = app.getSelectedItem().getBoundingBox();
      const padding = 20; scale = 2;
      region = { x: box.x - padding, y: box.y - padding, width: box.width + padding * 2, height: box.height + padding * 2 };
    }
    const canvas = exporter.renderRegionToCanvas(region, { scale, padding: 0 });
    window.__probeCanvas = canvas;
    // Export mapping used by renderRegionToCanvas: offset 0, zoom=scale,
    // pan = -region origin * scale.
    const map = (x, y) => ({ x: x * scale - region.x * scale, y: y * scale - region.y * scale });
    const handles = app.getSelectedItem().getResizeHandles().map((h) => ({ name: h.name, expected: map(h.x, h.y) }));
    const rrs = window.__probe.rr.filter((r) => r.cw === canvas.width);
    return {
      kind, canvas: { width: canvas.width, height: canvas.height }, region, scale, handles,
      rrSmall: rrs.filter((r) => r.w <= 20 && r.h <= 20),
      rrLarge: rrs.filter((r) => r.w > 100 && r.h > 100),
    };
  }, kind);

  const pix = await pixelErrors("probeCanvas", info.handles.map((h) => h.expected));
  const maxPix = Math.max(...pix.map((e) => e.bestError ?? Infinity));
  const smallCenters = info.rrSmall.map((r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 }));
  const instrErrs = info.handles.map((h) => {
    let best = Infinity;
    for (const c of smallCenters) best = Math.min(best, dist(c, h.expected));
    return +best.toFixed(4);
  });
  const maxInstr = instrErrs.length ? Math.max(...instrErrs) : Infinity;
  const hasOverlay = info.rrSmall.length >= info.handles.length && info.rrLarge.length >= 1;
  const ok = hasOverlay && maxInstr <= 1.0 && maxPix <= 1.0 && pix.every((p) => p.fullyVisible);
  check(`EXPORT-${kind}`, `${kind} export renders aligned selection box + handles`,
    ok, JSON.stringify({ hasOverlay, rrSmall: info.rrSmall.length, rrLarge: info.rrLarge.length, instrErrs, maxInstr: +maxInstr.toFixed(3), pix: pix.map((e) => ({ white: e.whiteError == null ? null : +e.whiteError.toFixed(2), ring: e.ringError == null ? null : +e.ringError.toFixed(2) })), maxPix: +maxPix.toFixed(2), dims: info.canvas }),
    { info: { ...info, rrSmall: undefined, rrLarge: undefined } });
  return { ok, info, maxInstr, maxPix };
};

const fullExport = await exportRegionCheck("full");
const areaExport = await exportRegionCheck("area");

const areaDownload = await (async () => {
  await page.evaluate(() => document.getElementById("app").startAreaExport({ fileName: "whiteboard-area-probe.png" }));
  await frameWait(page, 2);
  const worldToClient = async (wx, wy) => page.evaluate(([x, y]) => {
    const app = document.getElementById("app");
    const canvas = app.shadowRoot.querySelector("canvas");
    const r = canvas.getBoundingClientRect();
    const p = app.getCoordsContext().convertToCanvas(x, y);
    return { x: r.left + p.x, y: r.top + p.y };
  }, [wx, wy]);
  const a = await worldToClient(-170, -120);
  const b = await worldToClient(170, 120);
  const dlPromise = page.waitForEvent("download", { timeout: 20000 });
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 });
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
  const dl = await dlPromise;
  const p = await dl.path();
  const buf = fs.readFileSync(p);
  return { file: dl.suggestedFilename(), bytes: buf.length, isPng: buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 };
})();
check("A3-AREA-DL", "interactive selected-area gesture produces a valid PNG",
  areaDownload.isPng && areaDownload.bytes > 500, JSON.stringify(areaDownload), areaDownload);

// ===========================================================================
// A5: 20 rounds of zoom/pan/export — no drift, stable draw counts, no growth
// ===========================================================================
await setupRect("near");
const mem0 = await page.evaluate(() => { if (window.gc) window.gc(); return performance.memory ? performance.memory.usedJSHeapSize : null; });
const domCanvas0 = await page.evaluate(() => document.getElementById("app").shadowRoot.querySelectorAll("canvas").length);
const createdCanvas0 = await page.evaluate(() => window.__probe.canvasCreated);
const renderCount0 = await page.evaluate(() => document.getElementById("app").renderer.getRenderCount());

const roundRows = [];
let roundWorst = 0;
let renderCountsStable = true;
for (let i = 0; i < 20; i++) {
  const zoom = [0.5, 1, 2, 3][i % 4];
  const panX = ((-3000 + i * 271) % 6000) - 1500;
  const panY = ((2000 + i * 197) % 4000) - 1000;
  await page.evaluate(({ zoom, panX, panY }) => {
    const c = document.getElementById("app").getCoordsContext();
    c.setZoom(zoom); c.setCoords(panX, panY);
  }, { zoom, panX, panY });

  await page.evaluate(() => { window.__probe.clear = 0; window.__probe.rr.length = 0; });
  await page.evaluate(() => document.getElementById("app").draw());
  await frameWait(page, 3);
  const st = await page.evaluate(() => {
    const app = document.getElementById("app");
    const canvas = app.shadowRoot.querySelector("canvas");
    const c = app.getCoordsContext();
    const item = app.getSelectedItem();
    const handles = item.getResizeHandles().map((h) => ({ name: h.name, s: c.convertToCanvas(h.x, h.y) }));
    return { clear: window.__probe.clear, rr: window.__probe.rr.slice(), handles, canvasWidth: canvas.width, renderCount: app.renderer.getRenderCount() };
  });
  const small = st.rr.filter((r) => r.w <= 20 && r.h <= 20 && r.cw === st.canvasWidth);
  let err = 0;
  for (const h of st.handles) {
    let best = Infinity;
    for (const r of small) best = Math.min(best, dist({ x: r.x + r.w / 2, y: r.y + r.h / 2 }, h.s));
    err = Math.max(err, best);
  }
  if (st.clear !== 1 || small.length !== 2) renderCountsStable = false;
  roundWorst = Math.max(roundWorst, err);

  let exportOk = true;
  if (i % 5 === 4) {
    const exp = await page.evaluate(() => {
      const app = document.getElementById("app");
      app.renderer.flush();
      const canvas = app.shadowRoot.querySelector("canvas");
      const url = canvas.toDataURL("image/png");
      const bbox = app.exporter.getItemsBoundingBox();
      const rc = app.exporter.renderRegionToCanvas(bbox, { scale: 1.5, padding: 24 });
      return { urlLen: url.length, expW: rc.width, expH: rc.height };
    });
    exportOk = exp.urlLen > 1000 && exp.expW > 0;
  }
  roundRows.push({ i, zoom, pan: [panX, panY], err: +err.toFixed(4), clear: st.clear, handles: small.length, exportOk });
}

const mem1 = await page.evaluate(() => { if (window.gc) window.gc(); return performance.memory ? performance.memory.usedJSHeapSize : null; });
const domCanvas1 = await page.evaluate(() => document.getElementById("app").shadowRoot.querySelectorAll("canvas").length);
const createdCanvas1 = await page.evaluate(() => window.__probe.canvasCreated);
const renderCount1 = await page.evaluate(() => document.getElementById("app").renderer.getRenderCount());
const heapGrowthMB = mem0 != null && mem1 != null ? +((mem1 - mem0) / 1048576).toFixed(2) : null;

const residue = await page.evaluate(() => {
  const app = document.getElementById("app");
  const canvas = app.shadowRoot.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  const sig = () => {
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 0;
    for (let i = 0; i < d.length; i += 997) hash = (hash * 31 + d[i] + d[i + 1] * 7 + d[i + 2] * 13) | 0;
    return hash >>> 0;
  };
  const before = sig();
  app.renderer.flush();
  const afterFlush = sig();
  app.draw();
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    resolve({ before, afterFlush, afterRaf: sig(), same: before === afterFlush && afterFlush === sig() });
  })));
});

check("A5-ALIGN", "20 zoom/pan rounds: every round handle error <=1px",
  roundWorst <= 1.0, `worst round error ${roundWorst.toFixed(4)}px`, { roundWorst, rounds: roundRows });
check("A5-COALESCE", "each round's single requested draw yields exactly 1 render and 2 handle rects",
  renderCountsStable, "clear count and handle-rect count stable across all 20 rounds", { renderCountsStable });
check("A5-COUNT", "renderer render counter grows only with actual passes (no per-round multiplication)",
  renderCount1 > renderCount0 && renderCount1 - renderCount0 < 200,
  `renderCount ${renderCount0} -> ${renderCount1} (delta ${renderCount1 - renderCount0})`, { renderCount0, renderCount1 });
check("A5-MEM", "no unbounded canvas/DOM/heap growth across 20 rounds + exports",
  domCanvas1 === domCanvas0 && (heapGrowthMB == null || heapGrowthMB < 80),
  `domCanvas ${domCanvas0}->${domCanvas1}, canvasesCreated ${createdCanvas0}->${createdCanvas1}, heapGrowth ${heapGrowthMB}MB`,
  { mem0, mem1, heapGrowthMB, domCanvas0, domCanvas1, createdCanvas0, createdCanvas1 });
check("A5-RESIDUE", "re-rendering produces identical pixels (no ghosts/leftover handles)",
  residue.same, JSON.stringify(residue), residue);

check("NO-ERRORS", "no uncaught page/console errors during the whole probe",
  pageErrors.length === 0, pageErrors.slice(0, 5).join(" | "), { pageErrors });

const report = {
  label: LABEL, url: BASE, at: new Date().toISOString(),
  summary: { total: results.length, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length },
  results, alignmentRows,
};
const reportPath = path.join(OUT_DIR, `report-${LABEL}.json`);
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`\n===== SUMMARY ${report.summary.passed}/${report.summary.total} passed =====`);
console.log("Report:", reportPath);
await page.screenshot({ path: path.join(OUT_DIR, `final-${LABEL}.png`) });
await browser.close();
process.exit(report.summary.failed === 0 ? 0 : 1);
