import { test } from "node:test";
import assert from "node:assert/strict";
import { CoordsContext } from "../src/lib/coords.ts";
import {
  mapWorldRectToCanvas,
  drawResizeHandles,
  drawItemFrame,
  drawSelectionOverlays,
} from "../src/lib/selectionOverlay.ts";
import type { WhiteboardItem, WhiteboardItemType } from "../src/lib/item.ts";
import type { ResizeHandle } from "../src/lib/types.ts";

/**
 * Minimal 2D context mock recording the rounded-rectangle paths the overlay
 * code builds, plus the state calls it makes.
 */
function createCtxMock() {
  const roundRects: Array<{ x: number; y: number; w: number; h: number }> = [];
  const ctx = {
    roundRect(x: number, y: number, w: number, h: number) {
      roundRects.push({ x, y, w, h });
    },
    beginPath() {},
    save() {},
    restore() {},
    stroke() {},
    fill() {},
    strokeStyle: "",
    fillStyle: "",
    globalAlpha: 1,
    lineWidth: 1,
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetY: 0,
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, roundRects };
}

/** A tiny item double exposing the geometry the overlay needs. */
function createItem(
  handles: ResizeHandle[],
  box: { x: number; y: number; width: number; height: number },
  id = "item-1"
) {
  return {
    getId: () => id,
    getBoundingBox: () => box,
    getResizeHandles: () => handles,
    isResizable: () => handles.length > 0,
  } as unknown as WhiteboardItem<WhiteboardItemType>;
}

test("mapWorldRectToCanvas uses the shared mapping for both corners", () => {
  const coords = new CoordsContext(-3000, 2000, 2);
  coords.setOffset(640, 383.5); // odd-height canvas -> half-pixel vertical offset

  const box = { x: -150, y: -100, width: 300, height: 200 };
  const mapped = mapWorldRectToCanvas(coords, box);
  const tl = coords.convertToCanvas(box.x, box.y);
  const br = coords.convertToCanvas(box.x + box.width, box.y + box.height);

  assert.deepEqual(mapped, { left: tl.x, top: tl.y, right: br.x, bottom: br.y });
  // The mapped size is exactly width * zoom, with no separate zoom formula.
  assert.ok(Math.abs(mapped.right - mapped.left - box.width * 2) < 1e-9);
  assert.ok(Math.abs(mapped.bottom - mapped.top - box.height * 2) < 1e-9);
  // Large pan values and the half-pixel offset are carried through exactly.
  // Camera: pan (-3000, 2000), zoom 2, offset (640, 383.5).
  assert.equal(mapped.left, -2660); // -150 * 2 - 3000 + 640
  assert.equal(mapped.top, 2183.5); // -100 * 2 + 2000 + 383.5
  assert.equal(mapped.bottom, 2583.5); // 100 * 2 + 2000 + 383.5
});

test("resize handles are centered exactly on their mapped world points", () => {
  const coords = new CoordsContext(0, 0, 2);
  coords.setOffset(640, 383.5);
  const handles: ResizeHandle[] = [
    { name: "point-1", x: -150, y: -100 },
    { name: "point-2", x: 150, y: 100 },
  ];
  const item = createItem(handles, { x: -150, y: -100, width: 300, height: 200 });

  const idle = createCtxMock();
  drawResizeHandles(idle.ctx, coords, item, "#135aa0", null);
  assert.equal(idle.roundRects.length, 2);
  idle.roundRects.forEach((r, i) => {
    const center = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    const expected = coords.convertToCanvas(handles[i].x, handles[i].y);
    assert.ok(Math.abs(center.x - expected.x) < 1e-9, `handle ${i} center x`);
    assert.ok(Math.abs(center.y - expected.y) < 1e-9, `handle ${i} center y`);
    assert.equal(r.w, 9);
    assert.equal(r.h, 9);
  });

  // Hovering grows the handle symmetrically: same center, larger square.
  const hover = createCtxMock();
  drawResizeHandles(hover.ctx, coords, item, "#135aa0", "point-1");
  const hovered = hover.roundRects[0];
  const idleH = idle.roundRects[0];
  assert.equal(hovered.w, 11);
  assert.equal(hovered.h, 11);
  const hoverCenter = { x: hovered.x + hovered.w / 2, y: hovered.y + hovered.h / 2 };
  const idleCenter = { x: idleH.x + idleH.w / 2, y: idleH.y + idleH.h / 2 };
  assert.deepEqual(hoverCenter, idleCenter);
  const expected = coords.convertToCanvas(handles[0].x, handles[0].y);
  assert.ok(Math.abs(hoverCenter.x - expected.x) < 1e-9);
  assert.ok(Math.abs(hoverCenter.y - expected.y) < 1e-9);
});

test("drawItemFrame places the frame exactly padding pixels outside the box", () => {
  const coords = new CoordsContext(12345.67, -9876.5, 2.5);
  coords.setOffset(640, 400);
  const box = { x: 10, y: 20, width: 80, height: 60 };
  const item = createItem([], box);

  const mock = createCtxMock();
  drawItemFrame(mock.ctx, coords, item, "#135aa0", { halo: true });
  assert.equal(mock.roundRects.length, 1);
  const r = mock.roundRects[0];
  const tl = coords.convertToCanvas(box.x, box.y);
  const br = coords.convertToCanvas(box.x + box.width, box.y + box.height);
  assert.ok(Math.abs(r.x - (tl.x - 4)) < 1e-9);
  assert.ok(Math.abs(r.y - (tl.y - 4)) < 1e-9);
  assert.ok(Math.abs(r.x + r.w - (br.x + 4)) < 1e-9);
  assert.ok(Math.abs(r.y + r.h - (br.y + 4)) < 1e-9);
});

test("drawSelectionOverlays paints hover frame, selection frame and handles once", () => {
  const coords = new CoordsContext();
  coords.setOffset(640, 400);
  const selected = createItem(
    [{ name: "point-1", x: 0, y: 0 }, { name: "point-2", x: 100, y: 100 }],
    { x: 0, y: 0, width: 100, height: 100 }
  );
  const hovered = createItem([], { x: -200, y: -200, width: 40, height: 40 }, "hover-1");

  const mock = createCtxMock();
  drawSelectionOverlays(mock.ctx, coords, {
    selectedItem: selected,
    hoveredItem: hovered,
    hoveredResizeHandle: null,
    accent: "#135aa0",
  });
  // 1 hover frame + 1 selection frame + 2 handle squares.
  assert.equal(mock.roundRects.length, 4);

  // When the hovered item is the selected one, the quiet frame is not stacked.
  const mock2 = createCtxMock();
  drawSelectionOverlays(mock2.ctx, coords, {
    selectedItem: selected,
    hoveredItem: selected,
    hoveredResizeHandle: "point-1",
    accent: "#135aa0",
  });
  // 1 selection frame + 2 handles (the hover frame is skipped).
  assert.equal(mock2.roundRects.length, 3);
});
