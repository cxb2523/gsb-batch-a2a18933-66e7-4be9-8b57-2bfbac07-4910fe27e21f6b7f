import rough from "roughjs";
import { CoordsContext } from "../lib/coords";
import { WhiteboardItem, WhiteboardItemType } from "../lib/item";
import { DrawingContext } from "../lib/types";
import { rectsIntersect } from "../lib/geometry";
import { drawDottedBackground } from "../lib/background";
import {
  drawSelectionOverlays,
  drawItemFrame,
  drawResizeHandles,
  resolveAccentColor,
} from "../lib/selectionOverlay";

/**
 * The slice of the whiteboard that the renderer needs.
 */
export interface RendererHost {
  getCanvasElement(): HTMLCanvasElement | undefined;
  getCoordsContext(): CoordsContext;
  getItems(): WhiteboardItem<WhiteboardItemType>[];
  readonly dottedBackground: boolean;
  getSelectedItemId(): string | null;
  getSelectedItem(): WhiteboardItem<WhiteboardItemType> | null;
  getHoveredItem(): WhiteboardItem<WhiteboardItemType> | null;
  /** Name of the resize handle the pointer is currently over, if any. */
  getHoveredResizeHandle(): string | null;
  /**
   * Draw transient overlays (the active tool's overlay, the export marquee, …)
   * on top of the items and the selection boxes. Called at the end of a render.
   */
  drawOverlays(
    drawingContext: DrawingContext,
    context: CanvasRenderingContext2D,
    width: number,
    height: number
  ): void;
}

/**
 * Renders the whiteboard onto its canvas and coalesces redraws.
 *
 * Multiple {@link draw} calls within the same animation frame collapse into a
 * single render (CPU optimization), and items whose bounding box lies entirely
 * outside the viewport are skipped (viewport culling).
 *
 * The selection/hover frames and resize handles are painted by the shared
 * {@link drawSelectionOverlays} helper through the exact same coordinate
 * mapping as the items, so they stay aligned at every zoom and pan — and the
 * export controller reuses the very same helper for its PNGs.
 */
export class CanvasRenderer {
  // Used to coalesce redraws into a single render per frame.
  private scheduled = false;
  private rafId = 0;

  // Number of actual synchronous `render()` passes since construction. This is
  // an observable counter for probes/tests verifying that burst redraws
  // collapse and that interaction rounds do not multiply draws.
  private renderCount = 0;

  constructor(private readonly host: RendererHost) {}

  /**
   * Request a redraw. Redraws are coalesced with `requestAnimationFrame`, so
   * many calls within the same frame result in a single render.
   */
  draw(): void {
    if (this.scheduled) {
      return;
    }
    this.scheduled = true;
    this.rafId = requestAnimationFrame(() => {
      this.scheduled = false;
      this.render();
    });
  }

  /**
   * Force a synchronous redraw, cancelling any pending scheduled one. Used when
   * the canvas pixels must be up-to-date immediately (e.g. before exporting).
   */
  flush(): void {
    if (this.scheduled) {
      cancelAnimationFrame(this.rafId);
      this.scheduled = false;
    }
    this.render();
  }

  /**
   * Cancel any pending scheduled redraw (e.g. when the host is detached).
   */
  cancel(): void {
    if (this.scheduled) {
      cancelAnimationFrame(this.rafId);
      this.scheduled = false;
    }
  }

  /**
   * How many actual renders have been performed (including `flush` passes).
   */
  public getRenderCount(): number {
    return this.renderCount;
  }

  /**
   * Build a drawing context (2D context + Rough canvas + coordinates) for the
   * on-screen canvas.
   */
  generateDrawingContext(): DrawingContext {
    const canvas = this.host.getCanvasElement();
    const context = canvas?.getContext("2d");
    if (!canvas || !context) {
      throw new Error("Canvas not found");
    }
    // A fresh RoughCanvas per render keeps the seeded sketch jitter identical
    // between redraws (the seed restarts every pass), so static frames do not
    // flicker while the coalesced render loop runs.
    const roughCanvas = rough.canvas(canvas, { options: { seed: 42 } });
    return {
      canvas: context,
      roughCanvas,
      coords: this.host.getCoordsContext(),
    };
  }

  /**
   * The accent color the whiteboard is themed with, so that what is drawn on
   * the canvas follows the same `--sw-accent` token as the surrounding UI.
   */
  private getAccentColor(canvas: HTMLCanvasElement): string {
    return resolveAccentColor(canvas);
  }

  /**
   * Draw the bounding box (and, when resizable, the resize handles) of an item.
   *
   * Kept as the public, context-targeted entry point used by the component
   * bridge; the main render path goes through {@link drawSelectionOverlays}.
   *
   * @param context The 2D context to draw on.
   * @param item The item to outline.
   * @param boxColor Color of the box; defaults to the whiteboard accent color.
   * @param isResizable Whether to draw the item's resize handles.
   */
  drawItemBox(
    context: CanvasRenderingContext2D,
    item: WhiteboardItem<WhiteboardItemType>,
    boxColor?: string,
    isResizable = false
  ): void {
    const coords = this.host.getCoordsContext();
    const color = boxColor ?? this.getAccentColor(context.canvas);
    drawItemFrame(context, coords, item, color, { halo: true });
    if (isResizable) {
      drawResizeHandles(
        context,
        coords,
        item,
        color,
        this.host.getHoveredResizeHandle()
      );
    }
  }

  /**
   * Actually render the canvas: dotted background (if enabled), items (with
   * viewport culling), then the hover/selection boxes and finally the overlays.
   */
  private render(): void {
    const canvas = this.host.getCanvasElement();
    const context = canvas?.getContext("2d");
    if (!canvas || !context) {
      return;
    }

    this.renderCount += 1;

    const { width, height } = canvas;
    // Full clear every pass: because the whole surface is repainted from the
    // current model/camera, zoom/pan/export rounds can never leave ghost pixels
    // or stale handles behind.
    context.clearRect(0, 0, width, height);

    const coords = this.host.getCoordsContext();

    // Optional dotted background, drawn behind every item.
    if (this.host.dottedBackground) {
      drawDottedBackground(context, coords.toCamera(), width, height);
    }

    // Draw the items, skipping the ones that are not visible. The selected item
    // is always drawn: it may manage an on-screen editor (e.g. the text tool).
    const drawingContext = this.generateDrawingContext();
    const visibleRect = coords.getVisibleWorldRect(width, height);
    const selectedItemId = this.host.getSelectedItemId();
    this.host.getItems().forEach((item) => {
      if (item.getId() !== selectedItemId) {
        const box = item.getBoundingBox();
        if (box && !rectsIntersect(box, visibleRect)) {
          return;
        }
      }
      item.draw(drawingContext);
    });

    // Hover and selection chrome, using the shared mapping so the overlay is
    // pixel-consistent with the items (and with the PNG export passes).
    drawSelectionOverlays(context, coords, {
      selectedItem: this.host.getSelectedItem(),
      hoveredItem: this.host.getHoveredItem(),
      hoveredResizeHandle: this.host.getHoveredResizeHandle(),
      accent: this.getAccentColor(canvas),
    });

    // Transient overlays (tool cursor, export marquee) on top of everything.
    this.host.drawOverlays(drawingContext, context, width, height);
  }
}
