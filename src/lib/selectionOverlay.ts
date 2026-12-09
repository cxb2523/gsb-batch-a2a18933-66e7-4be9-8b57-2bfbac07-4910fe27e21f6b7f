/**
 * Selection / hover overlay rendering shared by the on-screen renderer and the
 * PNG export controllers.
 *
 * Every overlay coordinate is derived from the SAME {@link CoordsContext}
 * mapping that the items themselves are drawn through
 * (`convertToCanvas`). There is no second, hand-rolled zoom/pan formula for the
 * frame or the handles: a world rectangle maps its top-left and bottom-right
 * corners directly, and every handle is centered exactly on its mapped world
 * point. This is what keeps the frame hugging the shape and the handle centers
 * on the corners at any zoom level and any pan position — including cameras
 * whose pan values are very large — and on every target canvas (the visible
 * canvas or a detached export canvas with its own coordinate system).
 *
 * The chrome metrics (padding, line widths, handle size) are expressed in
 * target-canvas pixels so the selection UI keeps a constant on-screen size
 * while zooming. The optional `metricScale` multiplies them when rendering into
 * a higher-density export canvas; the geometric centers never depend on it.
 */
import type { CoordsContext } from "./coords";
import type { WhiteboardItem, WhiteboardItemType } from "./item";
import { RESIZE_HANDLE_SIZE, roundedRectPath } from "./canvas.ts";

/** Padding (target pixels) around an item's bounding box for its frame. */
export const BOX_PADDING = 4;

/** Corner radius of the selection/hover frame. */
export const BOX_RADIUS = 6;

/** Thickness of the frame outline, in target pixels. */
export const BOX_LINE_WIDTH = 1.5;

/** Wide, faint stroke under the selection outline (soft halo). */
export const BOX_HALO_LINE_WIDTH = 5;
export const BOX_HALO_ALPHA = 0.14;

/** Opacity of the quieter hover frame. */
export const HOVER_BOX_ALPHA = 0.4;

/** Fill of an idle resize handle. */
export const HANDLE_FILL = "#fff";

/** Corner radius of the resize handles. */
export const HANDLE_RADIUS = 2.5;

/** Extra size a hovered handle gains, symmetrically around its center. */
export const HANDLE_HOVER_GROWTH = 2;

/** Accent color used when the themed `--sw-accent` token cannot be read. */
export const DEFAULT_ACCENT = "#135aa0";

/**
 * The overlay state the renderer/export need in order to paint the same
 * selection and hover chrome that is visible on screen.
 */
export interface SelectionOverlayState {
  /** The item with the loud selection frame + resize handles, if any. */
  selectedItem: WhiteboardItem<WhiteboardItemType> | null;
  /** The item with the quiet hover frame, if any (skipped when selected). */
  hoveredItem: WhiteboardItem<WhiteboardItemType> | null;
  /** Name of the resize handle currently under the pointer, if any. */
  hoveredResizeHandle: string | null;
  /** Accent color for the frames and handle strokes/fills. */
  accent: string;
}

/**
 * Resolve the themed accent color from a live canvas's computed custom
 * property. Detached export canvases are not in the document, so callers pass
 * the on-screen canvas (or `undefined` to use the default).
 */
export function resolveAccentColor(canvas: HTMLCanvasElement | undefined | null): string {
  if (canvas) {
    const accent = getComputedStyle(canvas)
      .getPropertyValue("--sw-accent")
      .trim();
    if (accent) {
      return accent;
    }
  }
  return DEFAULT_ACCENT;
}

/**
 * Map a world-space bounding rectangle to target-canvas coordinates. Both
 * corners go through `convertToCanvas`, so the mapped width is exactly
 * `width * zoom` and large pan values are handled by the same inverse-free
 * mapping the items use.
 */
export function mapWorldRectToCanvas(
  coords: CoordsContext,
  rect: { x: number; y: number; width: number; height: number }
): { left: number; top: number; right: number; bottom: number } {
  const topLeft = coords.convertToCanvas(rect.x, rect.y);
  const bottomRight = coords.convertToCanvas(rect.x + rect.width, rect.y + rect.height);
  return {
    left: topLeft.x,
    top: topLeft.y,
    right: bottomRight.x,
    bottom: bottomRight.y,
  };
}

/**
 * Draw a single frame around an item. The frame is inset by `padding` from the
 * exact mapped bounding box; no rounding is applied to the geometry itself so
 * the outline stays centered on the mapped bounds (stroke anti-aliasing does
 * the rest).
 */
export function drawItemFrame(
  ctx: CanvasRenderingContext2D,
  coords: CoordsContext,
  item: WhiteboardItem<WhiteboardItemType>,
  color: string,
  options: {
    alpha?: number;
    halo?: boolean;
    padding?: number;
    lineWidth?: number;
    radius?: number;
    metricScale?: number;
  } = {}
): void {
  const boundingRect = item.getBoundingBox();
  if (!boundingRect) {
    return;
  }

  const scale = options.metricScale ?? 1;
  const padding = (options.padding ?? BOX_PADDING) * scale;
  const lineWidth = (options.lineWidth ?? BOX_LINE_WIDTH) * scale;
  const radius = (options.radius ?? BOX_RADIUS) * scale;

  const mapped = mapWorldRectToCanvas(coords, boundingRect);
  const left = mapped.left - padding;
  const top = mapped.top - padding;
  const width = mapped.right - mapped.left + padding * 2;
  const height = mapped.bottom - mapped.top + padding * 2;

  ctx.save();
  ctx.strokeStyle = color;
  roundedRectPath(ctx, left, top, width, height, radius);
  if (options.halo) {
    // The path is not consumed by stroking, so the halo and the crisp main
    // outline paint the exact same rounded rectangle.
    ctx.globalAlpha = BOX_HALO_ALPHA;
    ctx.lineWidth = BOX_HALO_LINE_WIDTH * scale;
    ctx.stroke();
  }
  ctx.globalAlpha = options.alpha ?? 1;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  ctx.restore();
}

/**
 * Draw the resize handles of an item. Each handle's square is built
 * symmetrically around the exact mapped handle point, so its center is the
 * corner regardless of zoom/pan or hover growth: growing the hovered handle
 * adds the same number of pixels on every side and cannot shift the center.
 */
export function drawResizeHandles(
  ctx: CanvasRenderingContext2D,
  coords: CoordsContext,
  item: WhiteboardItem<WhiteboardItemType>,
  color: string,
  hoveredHandleName: string | null,
  metricScale = 1
): void {
  const handles = item.getResizeHandles();
  if (handles.length === 0) {
    return;
  }

  ctx.save();
  for (const handle of handles) {
    const center = coords.convertToCanvas(handle.x, handle.y);
    const isHovered = handle.name === hoveredHandleName;
    const size =
      (isHovered ? RESIZE_HANDLE_SIZE + HANDLE_HOVER_GROWTH : RESIZE_HANDLE_SIZE) *
      metricScale;
    const half = size / 2;
    const radius = HANDLE_RADIUS * metricScale;
    const lineWidth = BOX_LINE_WIDTH * metricScale;

    // Symmetric path: the path's center is exactly the mapped handle point.
    roundedRectPath(ctx, center.x - half, center.y - half, size, size, radius);

    ctx.save();
    ctx.shadowColor = "rgba(15, 23, 42, 0.25)";
    ctx.shadowBlur = 4 * metricScale;
    ctx.shadowOffsetY = 1 * metricScale;
    ctx.fillStyle = isHovered ? color : HANDLE_FILL;
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Paint the complete selection/hover overlay set in the same order the screen
 * renderer uses: quiet hover frame first (unless the hovered item is the
 * selected one), then the loud selection frame with its resize handles.
 *
 * This is the single entry point shared by the on-screen render and the
 * full-board / region export renders, which is what guarantees the exported
 * frames and handles sit on the same geometry as the screen.
 */
export function drawSelectionOverlays(
  ctx: CanvasRenderingContext2D,
  coords: CoordsContext,
  state: SelectionOverlayState,
  options: { metricScale?: number; includeHover?: boolean; includeSelection?: boolean } = {}
): void {
  const scale = options.metricScale ?? 1;
  const includeHover = options.includeHover ?? true;
  const includeSelection = options.includeSelection ?? true;
  const selectedId = state.selectedItem?.getId() ?? null;

  if (includeHover && state.hoveredItem && state.hoveredItem.getId() !== selectedId) {
    drawItemFrame(ctx, coords, state.hoveredItem, state.accent, {
      alpha: HOVER_BOX_ALPHA,
      metricScale: scale,
    });
  }

  if (includeSelection && state.selectedItem) {
    drawItemFrame(ctx, coords, state.selectedItem, state.accent, {
      halo: true,
      metricScale: scale,
    });
    if (state.selectedItem.isResizable()) {
      drawResizeHandles(
        ctx,
        coords,
        state.selectedItem,
        state.accent,
        state.hoveredResizeHandle,
        scale
      );
    }
  }
}
