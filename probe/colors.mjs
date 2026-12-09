/**
 * Verify handle fill/stroke colors and exact center pixels in idle and hover
 * states, on both the main canvas and an export canvas.
 */
import { chromium } from "playwright";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.on("pageerror", (e) => console.error("pageerror", e.message));
await page.goto("http://localhost:5179/app.html", { waitUntil: "load" });
await page.waitForFunction(() => document.getElementById("app")?.shadowRoot?.querySelectorAll(".tools button").length === 12);
await new Promise((r) => setTimeout(r, 400));

const report = await page.evaluate(async () => {
  const app = document.getElementById("app");
  app.clear();
  const c = app.getCoordsContext();
  c.setZoom(2); c.setCoords(0, 0);
  app.importItem({
    id: "rect-c", type: "rect",
    data: { x1: -150, y1: -100, x2: 150, y2: 100, options: { stroke: "#000000", strokeWidth: 4, fill: "transparent" } },
  });
  app.setSelectedItemId("rect-c");
  app.setHoveredResizeHandle(null);
  app.renderer.flush();

  const canvas = app.shadowRoot.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  const read = (x, y) => {
    const d = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return [d[0], d[1], d[2], d[3]];
  };
  const handles = app.getSelectedItem().getResizeHandles().map((h) => ({ name: h.name, p: c.convertToCanvas(h.x, h.y) }));

  const sampleState = (hover) => {
    app.setHoveredResizeHandle(hover);
    app.renderer.flush();
    return handles.map((h) => {
      const p = h.p;
      // Sample center and a ring-edge point.
      return {
        name: h.name, center: [+p.x.toFixed(2), +p.y.toFixed(2)],
        centerPx: read(p.x, p.y),
        edgePx: read(p.x + 4, p.y),
        // 5x5 average around center for robustness
      };
    });
  };

  const idle = sampleState(null);
  const hover1 = sampleState("point-1");
  const hover2 = sampleState("point-2");
  app.setHoveredResizeHandle(null);
  app.renderer.flush();

  // Export canvas color check (full region, scale 2).
  const bbox = app.exporter.getItemsBoundingBox();
  const scale = 2, padding = 24;
  const region = { x: bbox.x - padding, y: bbox.y - padding, width: bbox.width + padding * 2, height: bbox.height + padding * 2 };
  const ec = app.exporter.renderRegionToCanvas(region, { scale, padding: 0 });
  const ectx = ec.getContext("2d");
  const emap = (h) => ({ x: h.x * scale - region.x * scale, y: h.y * scale - region.y * scale });
  const ehandles = app.getSelectedItem().getResizeHandles().map((h) => {
    const p = emap(h);
    const d = ectx.getImageData(Math.round(p.x), Math.round(p.y), 1, 1).data;
    return { name: h.name, p: [+p.x.toFixed(1), +p.y.toFixed(1)], centerPx: [d[0], d[1], d[2], d[3]] };
  });

  return { canvasSize: [canvas.width, canvas.height], idle, hover1, hover2, exportSize: [ec.width, ec.height], ehandles };
});

console.log(JSON.stringify(report, null, 2));
await browser.close();
