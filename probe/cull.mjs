/**
 * Verify viewport culling in the real renderer: non-selected items whose
 * bounding box is outside the visible world rect are not drawn; the selected
 * item is always drawn (it may host an editor).
 */
import { chromium } from "playwright";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.on("pageerror", (e) => console.error("pageerror", e.message));
await page.goto(`http://localhost:${process.env.PROBE_PORT || "5179"}/app.html`, { waitUntil: "load" });
await page.waitForFunction(() => document.getElementById("app")?.shadowRoot?.querySelectorAll(".tools button").length === 12);
await new Promise((r) => setTimeout(r, 400));

const result = await page.evaluate(() => {
  // Instrument roundRect to read the actual painted handle centers.
  const rrs = [];
  const RR = CanvasRenderingContext2D.prototype.roundRect;
  CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h) {
    rrs.push({ x, y, w, h, cw: this.canvas ? this.canvas.width : -1 });
    return RR.call(this, x, y, w, h);
  };

  const app = document.getElementById("app");
  app.clear();
  const c = app.getCoordsContext();
  c.setZoom(1); c.setCoords(0, 0);

  const near = app.importItem({
    id: "near", type: "rect",
    data: { x1: -100, y1: -100, x2: 100, y2: 100, options: { stroke: "#000", strokeWidth: 2, fill: "transparent" } },
  });
  const far = app.importItem({
    id: "far", type: "rect",
    data: { x1: 10000, y1: 10000, x2: 10200, y2: 10200, options: { stroke: "#000", strokeWidth: 2, fill: "transparent" } },
  });

  // --- Offset-based pan (the Move tool mutates offset, not pan) -----------
  // Shift the centered offset by a large amount, like dragging with the move
  // tool far from the origin; the near rect must stay glued to its handles.
  const baseOffset = c.getOffset();
  c.setOffset(baseOffset.x - 3000, baseOffset.y + 2000);
  app.setSelectedItemId("near");
  app.renderer.flush();
  const canvas = app.shadowRoot.querySelector("canvas");
  const offsetHandles = app.getSelectedItem().getResizeHandles().map((h) => ({
    name: h.name, expected: c.convertToCanvas(h.x, h.y),
  }));
  const offsetSmall = rrs.filter((r) => r.w <= 20 && r.h <= 20 && r.cw === canvas.width);
  const offsetErrors = offsetHandles.map((h) => {
    let best = Infinity;
    for (const r of offsetSmall) {
      best = Math.min(best, Math.hypot(r.x + r.w / 2 - h.expected.x, r.y + r.h / 2 - h.expected.y));
    }
    return +best.toFixed(6);
  });
  // Restore the normal centered offset for the culling scenarios.
  c.setOffset(baseOffset.x, baseOffset.y);

  const counts = { near: 0, far: 0 };
  for (const item of app.getItems()) {
    const id = item.getId();
    const orig = item.draw.bind(item);
    item.draw = (ctx) => { counts[id]++; return orig(ctx); };
  }

  const visible = c.getVisibleWorldRect(canvas.width, canvas.height);

  // No selection: both items are non-selected; the far one must be culled.
  app.setSelectedItemId(null);
  app.renderer.flush();
  const afterNone = { ...counts };

  // Select the on-screen item: it draws; the far one still culled.
  counts.near = 0; counts.far = 0;
  app.setSelectedItemId("near");
  app.renderer.flush();
  const afterNearSelected = { ...counts };

  // Select the OFF-SCREEN item: the renderer always draws the selected item.
  counts.near = 0; counts.far = 0;
  app.setSelectedItemId("far");
  app.renderer.flush();
  const afterFarSelected = { ...counts };

  return { visible, offsetErrors, afterNone, afterNearSelected, afterFarSelected };
});

console.log(JSON.stringify(result, null, 2));
const offsetOk = result.offsetErrors.every((e) => e <= 1e-6);
const ok =
  offsetOk &&
  result.afterNone.near >= 1 && result.afterNone.far === 0 &&
  result.afterNearSelected.near >= 1 && result.afterNearSelected.far === 0 &&
  result.afterFarSelected.far >= 1;
console.log(ok ? "CULL/OFFSET-PAN CHECK PASS" : "CULL/OFFSET-PAN CHECK FAIL");
await browser.close();
process.exit(ok ? 0 : 1);
