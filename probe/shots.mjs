/**
 * Produce visual evidence screenshots / export PNGs for manual inspection.
 * Usage: node probe/shots.mjs [label]
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LABEL = process.argv[2] || "shots";
const OUT = path.join(__dirname, "reports", `shots-${LABEL}`);
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
page.on("pageerror", (e) => console.error("pageerror", e.message));
await page.goto("http://localhost:5179/app.html", { waitUntil: "load" });
await page.waitForFunction(() => document.getElementById("app")?.shadowRoot?.querySelectorAll(".tools button").length === 12);
await sleep(400);

const setup = async (payload) => page.evaluate((payload) => {
  const app = document.getElementById("app");
  app.clear();
  const c = app.getCoordsContext();
  c.setZoom(payload.zoom ?? 1);
  c.setCoords(payload.panX ?? 0, payload.panY ?? 0);
  const item = app.importItem({ id: payload.id, type: "rect", data: payload.data });
  app.setSelectedItemId(payload.id);
  app.setHoveredResizeHandle(payload.hover ?? null);
  app.renderer.flush();
}, payload);

const near = {
  id: "rect-near",
  data: { x1: -150, y1: -100, x2: 150, y2: 100, options: { stroke: "#000000", strokeWidth: 4, fill: "transparent" } },
};
const far = {
  id: "rect-far",
  data: { x1: 2900, y1: -2100, x2: 3200, y2: -1900, options: { stroke: "#000000", strokeWidth: 4, fill: "transparent" } },
};

// 1) zoom 2, idle handles
await setup({ ...near, zoom: 2 });
await sleep(150);
await page.screenshot({ path: path.join(OUT, "screen-z2.png") });

// 2) zoom 2 with the top-left handle hovered (growth, center fixed)
await page.evaluate(() => document.getElementById("app").setHoveredResizeHandle("point-1"));
await sleep(150);
await page.evaluate(() => document.getElementById("app").renderer.flush());
await page.screenshot({ path: path.join(OUT, "screen-z2-hover.png") });
await page.evaluate(() => document.getElementById("app").setHoveredResizeHandle(null));

// 3) zoom 0.5
await setup({ ...near, zoom: 0.5 });
await sleep(150);
await page.screenshot({ path: path.join(OUT, "screen-z05.png") });

// 4) A2: far world item + far pan values
await setup({ ...far, zoom: 1, panX: -3000, panY: 2000 });
await sleep(150);
await page.screenshot({ path: path.join(OUT, "screen-far-pan.png") });

// 5) zoom 4 (corners at canvas edges)
await setup({ ...near, zoom: 4 });
await sleep(150);
await page.screenshot({ path: path.join(OUT, "screen-z4.png") });

// 6) Export full board and area, composited on white exactly like downloads.
const exportPng = async (kind) => page.evaluate((kind) => {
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
    const padding = 24; scale = 2;
    region = { x: box.x - padding, y: box.y - padding, width: box.width + padding * 2, height: box.height + padding * 2 };
  }
  const src = exporter.renderRegionToCanvas(region, { scale, padding: 0 });
  const out = document.createElement("canvas");
  out.width = src.width; out.height = src.height;
  const octx = out.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, out.width, out.height);
  octx.drawImage(src, 0, 0);
  return { url: out.toDataURL("image/png"), width: out.width, height: out.height };
}, kind);

// Re-select the near rect at zoom 1 for deterministic export framing.
await setup({ ...near, zoom: 1 });
const full = await exportPng("full");
fs.writeFileSync(path.join(OUT, "export-full.png"), Buffer.from(full.url.split(",")[1], "base64"));
const area = await exportPng("area");
fs.writeFileSync(path.join(OUT, "export-area.png"), Buffer.from(area.url.split(",")[1], "base64"));
console.log("saved", OUT, { full: [full.width, full.height], area: [area.width, area.height] });

await browser.close();
