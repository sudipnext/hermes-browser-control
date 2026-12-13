// Labeled screenshots: which interactive elements get a numbered box, where
// the boxes and their number badges go on the image, and how the text block
// lists them. Pure: the extension measures elements (CSS px, viewport
// coordinates) and draws the result onto the captured image.
import type { Rect, ScreenshotLabel } from "./methods.js";

/** At most this many elements are labeled per screenshot. */
export const MAX_LABELS = 60;
/** Elements smaller than this (visible CSS px, either side) aren't labeled. */
export const MIN_LABEL_SIDE = 4;
/** Badge font size and height, in image pixels. */
export const BADGE_FONT_PX = 11;
export const BADGE_HEIGHT = 14;
/** Approximate width of one digit of the badge font, in image pixels. */
const DIGIT_WIDTH = 6.5;
const BADGE_PADDING = 3;
/** Above this visible area (CSS px²) a bigger element isn't worth more: page-sized wrappers don't crowd out buttons. */
const AREA_CAP = 15_000;

/**
 * Distinct, dark-enough colours for white badge text (WCAG contrast >= 4.5
 * against white), cycled by label number so neighbours differ.
 */
export const LABEL_COLORS = ["#c2185b", "#1565c0", "#2e7d32", "#6a1b9a", "#bf360c", "#00695c", "#4527a0", "#ad1457"];

/** An element that could be labeled: its ref and box in viewport CSS px. */
export interface LabelCandidate {
  ref: string;
  role: string;
  name: string;
  container?: string;
  box: Rect;
}

/**
 * How viewport CSS px map onto the image: the image's top-left is CSS point
 * (originX, originY) and it has `scale` image px per CSS px. A full
 * screenshot has origin 0,0 and scale devicePixelRatio * downscale; a region
 * screenshot starts at the region's CSS corner.
 */
export interface ImageMapping {
  originX: number;
  originY: number;
  scale: number;
  /** Image size in pixels. */
  width: number;
  height: number;
}

/** A label ready to draw: the element's box and the badge's box, in image px. */
export interface PlacedLabel extends ScreenshotLabel {
  badge: Rect;
  color: string;
}

export interface LabelLayout {
  labels: PlacedLabel[];
  /** Candidates in view that weren't labeled (cap or too small). */
  omitted: number;
}

/** A CSS-px viewport rectangle on the image (image px), clipped to it; null if none of it shows. */
export function cssRectToImage(r: Rect, m: ImageMapping): Rect | null {
  const x0 = Math.max(0, (r.x - m.originX) * m.scale);
  const y0 = Math.max(0, (r.y - m.originY) * m.scale);
  const x1 = Math.min(m.width, (r.x + r.width - m.originX) * m.scale);
  const y1 = Math.min(m.height, (r.y + r.height - m.originY) * m.scale);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  const x = Math.round(x0);
  const y = Math.round(y0);
  return { x, y, width: Math.max(1, Math.round(x1) - x), height: Math.max(1, Math.round(y1) - y) };
}

/** Badge size for a label number. */
export function badgeSize(label: number): { width: number; height: number } {
  return { width: Math.ceil(String(label).length * DIGIT_WIDTH + 2 * BADGE_PADDING), height: BADGE_HEIGHT };
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Shift a rectangle so it lies inside width x height (if it fits). */
function inside(r: Rect, width: number, height: number): Rect {
  return {
    ...r,
    x: Math.max(0, Math.min(r.x, width - r.width)),
    y: Math.max(0, Math.min(r.y, height - r.height)),
  };
}

/**
 * Where a badge goes: just outside the element's top-left corner if that is
 * free, else beside or below it, and inside the corner only as a last resort,
 * so the badge doesn't cover the element's own text. Badges never overlap one
 * another if any spot avoids it, and avoid covering other labeled elements.
 */
function placeBadge(box: Rect, size: { width: number; height: number }, placed: Rect[], boxes: Rect[], m: ImageMapping): Rect {
  const { width: w, height: h } = size;
  const spots: Rect[] = [
    { x: box.x, y: box.y - h, width: w, height: h }, // above, left-aligned
    { x: box.x - w, y: box.y, width: w, height: h }, // left, top-aligned
    { x: box.x + box.width - w, y: box.y - h, width: w, height: h }, // above, right-aligned
    { x: box.x + box.width, y: box.y, width: w, height: h }, // right, top-aligned
    { x: box.x, y: box.y + box.height, width: w, height: h }, // below, left-aligned
    { x: box.x, y: box.y, width: w, height: h }, // inside the top-left corner
  ].map((r) => inside(r, m.width, m.height));
  const area = w * h;
  let best = spots[0]!;
  let bestCost = Infinity;
  spots.forEach((spot, i) => {
    let cost = i * 0.01;
    for (const p of placed) cost += (1000 * overlap(spot, p)) / area;
    for (const b of boxes) if (b !== box) cost += (3 * overlap(spot, b)) / area;
    cost += overlap(spot, box) / area;
    if (cost < bestCost) {
      best = spot;
      bestCost = cost;
    }
  });
  return best;
}

/**
 * Choose up to `max` candidates and lay out their boxes and badges on the
 * image. Elements bigger and fully in view rank first (a big area is capped
 * so page-sized wrappers don't win); ties go to the one higher up. The chosen
 * ones are numbered in reading order: top to bottom, then left to right.
 */
export function layoutLabels(candidates: LabelCandidate[], m: ImageMapping, max: number = MAX_LABELS): LabelLayout {
  const minSide = MIN_LABEL_SIDE * m.scale;
  const seen = new Set<string>();
  const visible: Array<{ c: LabelCandidate; box: Rect; score: number }> = [];
  let omitted = 0;
  for (const c of candidates) {
    if (seen.has(c.ref)) continue;
    seen.add(c.ref);
    const box = cssRectToImage(c.box, m);
    if (!box) continue; // not in this image at all
    if (box.width < minSide || box.height < minSide) {
      omitted++;
      continue;
    }
    const cssArea = (box.width * box.height) / (m.scale * m.scale);
    const full = c.box.width * c.box.height;
    const fraction = full > 0 ? Math.min(1, cssArea / full) : 0;
    visible.push({ c, box, score: Math.min(cssArea, AREA_CAP) * (fraction > 0.95 ? 1 : 0.5) });
  }
  const chosen = [...visible]
    .sort((a, b) => b.score - a.score || a.box.y - b.box.y || a.box.x - b.box.x)
    .slice(0, Math.max(0, max));
  omitted += visible.length - chosen.length;
  // Reading order: top to bottom by rows, left to right within a row. An
  // element joins a row when it overlaps the row's first element by half its
  // height and is of similar height (a textarea shares the row of the fields
  // beside it; a tall scroll box doesn't pull in everything next to it).
  chosen.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const rows: Array<{ anchor: Rect; items: typeof chosen }> = [];
  const sameRow = (a: Rect, b: Rect): boolean => {
    const lo = Math.min(a.height, b.height);
    const hi = Math.max(a.height, b.height);
    const shared = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return hi <= 3 * lo && shared >= lo / 2;
  };
  for (const v of chosen) {
    const row = rows.find((r) => sameRow(r.anchor, v.box));
    if (row) row.items.push(v);
    else rows.push({ anchor: v.box, items: [v] });
  }
  chosen.length = 0;
  for (const r of rows) chosen.push(...r.items.sort((a, b) => a.box.x - b.box.x));

  const boxes = chosen.map((v) => v.box);
  const placed: Rect[] = [];
  const labels = chosen.map(({ c, box }, i): PlacedLabel => {
    const label = i + 1;
    const badge = placeBadge(box, badgeSize(label), placed, boxes, m);
    placed.push(badge);
    return {
      label,
      ref: c.ref,
      role: c.role,
      name: c.name,
      ...(c.container ? { container: c.container } : {}),
      box,
      badge,
      color: LABEL_COLORS[i % LABEL_COLORS.length]!,
    };
  });
  return { labels, omitted };
}

/** Strip the drawing details: what the agent gets back. */
export function screenshotLabels(placed: PlacedLabel[]): ScreenshotLabel[] {
  return placed.map(({ badge: _badge, color: _color, ...label }) => label);
}

function clipText(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** One line of the text block: `[3] ref=e41 button "Save" (container: Billing)`. */
export function formatLabelLine(l: ScreenshotLabel): string {
  const name = l.name ? ` ${JSON.stringify(clipText(l.name, 80))}` : "";
  const container = l.container ? ` (container: ${clipText(l.container, 60)})` : "";
  return `[${l.label}] ref=${l.ref} ${l.role}${name}${container}`;
}

/** The text block listing a labeled screenshot's elements. */
export function formatLabels(labels: ScreenshotLabel[], omitted = 0): string {
  if (labels.length === 0) {
    return "Labels: no interactive elements in view. Use find or read_page, or x/y from this screenshot.";
  }
  const more = omitted > 0 ? `, ${omitted} more in view unlabeled (small or over the cap of ${MAX_LABELS})` : "";
  const head = `Labels (${labels.length}${more}). Act by ref, e.g. click with ref "${labels[0]!.ref}"; the numbers only match boxes to refs:`;
  return [head, ...labels.map(formatLabelLine)].join("\n");
}
