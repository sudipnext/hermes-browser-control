// Draws a labeled screenshot's boxes and number badges onto the captured
// image (OffscreenCanvas in the service worker / background page), never into
// the page. Boxes are a thin coloured outline with a white halo so they show
// on light and dark pages; badges are small filled tags with white digits,
// placed by layoutLabels so they don't cover the element's own text.
import { BADGE_FONT_PX, type PlacedLabel } from "@hermes-browser-control/shared";

/** The subset of CanvasRenderingContext2D used here (a fake one in unit tests). */
export interface LabelContext {
  lineWidth: number;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  globalAlpha: number;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  save(): void;
  restore(): void;
}

/** Outline width in image px; the halo is drawn under it, wider. */
export const OUTLINE_WIDTH = 1.5;
const HALO_WIDTH = 3.5;

export function drawLabels(ctx: LabelContext, labels: readonly PlacedLabel[]): void {
  if (labels.length === 0) return;
  ctx.save();
  try {
    // Outlines first, then every badge on top, so no outline crosses a number.
    for (const l of labels) {
      // Half-pixel inset so a 1.5 px line stays crisp and inside the image.
      const x = l.box.x + 0.75;
      const y = l.box.y + 0.75;
      const w = Math.max(0, l.box.width - 1.5);
      const h = Math.max(0, l.box.height - 1.5);
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = HALO_WIDTH;
      ctx.strokeStyle = "#ffffff";
      ctx.strokeRect(x, y, w, h);
      ctx.globalAlpha = 1;
      ctx.lineWidth = OUTLINE_WIDTH;
      ctx.strokeStyle = l.color;
      ctx.strokeRect(x, y, w, h);
    }
    ctx.font = `bold ${BADGE_FONT_PX}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const l of labels) {
      const b = l.badge;
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(b.x - 1, b.y - 1, b.width + 2, b.height + 2);
      ctx.fillStyle = l.color;
      ctx.fillRect(b.x, b.y, b.width, b.height);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(String(l.label), b.x + b.width / 2, b.y + b.height / 2 + 0.5);
    }
  } finally {
    ctx.restore();
  }
}
