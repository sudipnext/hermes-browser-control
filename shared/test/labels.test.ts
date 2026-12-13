import { describe, expect, it } from "vitest";
import {
  BADGE_HEIGHT,
  LABEL_COLORS,
  MAX_LABELS,
  badgeSize,
  cssRectToImage,
  formatLabelLine,
  formatLabels,
  layoutLabels,
  planScreenshot,
  screenshotLabels,
  type ImageMapping,
  type LabelCandidate,
  type Rect,
} from "../src/index.js";

/** The mapping of a full screenshot of a cssWidth x cssHeight viewport at `dpr`. */
function fullMapping(cssWidth: number, cssHeight: number, dpr: number): ImageMapping {
  const plan = planScreenshot(cssWidth, cssHeight, dpr);
  return { originX: 0, originY: 0, scale: dpr * plan.downscale, width: plan.width, height: plan.height };
}

const cand = (ref: string, box: Rect, extra: Partial<LabelCandidate> = {}): LabelCandidate => ({
  ref,
  role: "button",
  name: ref.toUpperCase(),
  box,
  ...extra,
});

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function within(r: Rect, m: ImageMapping): boolean {
  return r.x >= 0 && r.y >= 0 && r.x + r.width <= m.width && r.y + r.height <= m.height;
}

describe("cssRectToImage", () => {
  it("maps 1:1 at devicePixelRatio 1 without downscaling", () => {
    const m = fullMapping(800, 600, 1);
    expect(m.scale).toBe(1);
    expect(cssRectToImage({ x: 10, y: 20, width: 100, height: 30 }, m)).toEqual({ x: 10, y: 20, width: 100, height: 30 });
  });

  it("maps through the screenshot's downscale at devicePixelRatio 2", () => {
    // 1000x700 CSS at DPR 2 = 2000x1400 device px, downscaled to 1282x897: 1.282 image px per CSS px.
    // Edges round to whole pixels: 128.2 -> 128 and 384.6 -> 385.
    const m = fullMapping(1000, 700, 2);
    expect(m.width).toBe(1282);
    expect(m.scale).toBeCloseTo(1.282, 3);
    expect(cssRectToImage({ x: 100, y: 50, width: 200, height: 40 }, m)).toEqual({ x: 128, y: 64, width: 257, height: 51 });
    // A full-viewport element covers the whole image.
    expect(cssRectToImage({ x: 0, y: 0, width: 1000, height: 700 }, m)).toEqual({ x: 0, y: 0, width: 1282, height: 897 });
  });

  it("maps through a downscale at devicePixelRatio 1 too (wide viewport)", () => {
    const m = fullMapping(1920, 1080, 1);
    expect(m.scale).toBeLessThan(1);
    const r = cssRectToImage({ x: 960, y: 540, width: 100, height: 100 }, m)!;
    expect(r.x).toBe(Math.round(960 * m.scale));
    expect(r.width).toBe(Math.round((960 + 100) * m.scale) - r.x);
  });

  it("clips to the image and drops what is outside it", () => {
    const m = fullMapping(800, 600, 1);
    expect(cssRectToImage({ x: -50, y: 580, width: 100, height: 100 }, m)).toEqual({ x: 0, y: 580, width: 50, height: 20 });
    expect(cssRectToImage({ x: 0, y: 700, width: 100, height: 100 }, m)).toBeNull();
    expect(cssRectToImage({ x: 900, y: 0, width: 100, height: 100 }, m)).toBeNull();
  });

  it("maps relative to a region's origin at the region's scale", () => {
    // A zoomed region: CSS (200, 100) is the image's top-left, 2 image px per CSS px.
    const m: ImageMapping = { originX: 200, originY: 100, scale: 2, width: 600, height: 400 };
    expect(cssRectToImage({ x: 210, y: 120, width: 50, height: 20 }, m)).toEqual({ x: 20, y: 40, width: 100, height: 40 });
    expect(cssRectToImage({ x: 10, y: 10, width: 50, height: 20 }, m)).toBeNull();
  });
});

describe("layoutLabels", () => {
  const m = fullMapping(800, 600, 1);

  it("numbers elements in reading order: top to bottom, left to right", () => {
    const { labels } = layoutLabels(
      [
        cand("e3", { x: 400, y: 300, width: 80, height: 30 }),
        cand("e1", { x: 300, y: 50, width: 80, height: 30 }),
        cand("e2", { x: 50, y: 52, width: 80, height: 30 }),
      ],
      m,
    );
    expect(labels.map((l) => [l.label, l.ref])).toEqual([
      [1, "e2"],
      [2, "e1"],
      [3, "e3"],
    ]);
  });

  it("keeps a tall field in the row of the fields beside it, but not a much taller box", () => {
    const { labels } = layoutLabels(
      [
        cand("notes", { x: 600, y: 135, width: 180, height: 38 }), // taller textarea, top edge higher
        cand("name", { x: 50, y: 158, width: 180, height: 20 }),
        cand("go", { x: 790, y: 158, width: 10, height: 20 }),
        cand("scroller", { x: 0, y: 200, width: 200, height: 120 }),
        cand("beside", { x: 300, y: 280, width: 80, height: 20 }),
        cand("inner", { x: 10, y: 230, width: 80, height: 20 }),
      ],
      m,
    );
    expect(labels.map((l) => l.ref)).toEqual(["name", "notes", "go", "scroller", "inner", "beside"]);
  });

  it("caps the count, keeping the bigger, fully visible elements", () => {
    const candidates: LabelCandidate[] = [];
    for (let i = 0; i < 70; i++) {
      candidates.push(cand(`s${i}`, { x: (i % 10) * 70 + 10, y: Math.floor(i / 10) * 60 + 100, width: 20, height: 20 }));
    }
    candidates.push(cand("big", { x: 10, y: 10, width: 300, height: 40 }));
    // Mostly outside the viewport: counts for less than its size.
    candidates.push(cand("cut", { x: 790, y: 10, width: 300, height: 40 }));
    const { labels, omitted } = layoutLabels(candidates, m);
    expect(labels).toHaveLength(MAX_LABELS);
    expect(omitted).toBe(72 - MAX_LABELS);
    expect(labels.map((l) => l.ref)).toContain("big");
    expect(labels[0]!.ref).toBe("big");
    expect(new Set(labels.map((l) => l.label))).toEqual(new Set(Array.from({ length: MAX_LABELS }, (_, i) => i + 1)));
  });

  it("skips elements too small to see and elements outside the image, counting only the small ones", () => {
    const { labels, omitted } = layoutLabels(
      [
        cand("tiny", { x: 10, y: 10, width: 2, height: 30 }),
        cand("gone", { x: 10, y: 900, width: 80, height: 30 }),
        cand("ok", { x: 100, y: 100, width: 80, height: 30 }),
        cand("ok", { x: 100, y: 100, width: 80, height: 30 }),
      ],
      m,
    );
    expect(labels.map((l) => l.ref)).toEqual(["ok"]);
    expect(omitted).toBe(1);
  });

  it("puts the badge just above the element's top-left corner, off its text, when there is room", () => {
    const { labels } = layoutLabels([cand("e1", { x: 100, y: 100, width: 80, height: 30 })], m);
    const [l] = labels;
    expect(l!.badge).toEqual({ x: 100, y: 100 - BADGE_HEIGHT, ...badgeSize(1) });
    expect(overlaps(l!.badge, l!.box)).toBe(false);
  });

  it("keeps badges inside the image at its edges", () => {
    const { labels } = layoutLabels(
      [cand("top", { x: 0, y: 0, width: 80, height: 30 }), cand("corner", { x: 760, y: 580, width: 40, height: 20 })],
      m,
    );
    for (const l of labels) expect(within(l.badge, m)).toBe(true);
    // No room above the top one: beside or below it, not over it, if possible.
    expect(overlaps(labels[0]!.badge, labels[0]!.box)).toBe(false);
  });

  it("doesn't stack badges of neighbouring elements on each other", () => {
    // A tight row of buttons: the spot above each one's corner is free, but a column of fields
    // directly under one another leaves no gap above, so badges must go beside them.
    const row = Array.from({ length: 6 }, (_, i) => cand(`r${i}`, { x: 100 + i * 40, y: 100, width: 36, height: 24 }));
    const column = Array.from({ length: 6 }, (_, i) => cand(`c${i}`, { x: 300, y: 300 + i * 26, width: 200, height: 24 }));
    const { labels } = layoutLabels([...row, ...column], m);
    for (const a of labels) {
      for (const b of labels) if (a !== b) expect(overlaps(a.badge, b.badge), `${a.ref} vs ${b.ref}`).toBe(false);
    }
    // Neither covers its own element's text.
    for (const l of labels) expect(overlaps(l.badge, l.box), l.ref).toBe(false);
  });

  it("gives neighbours different colours with enough contrast for white digits", () => {
    const { labels } = layoutLabels(
      Array.from({ length: 3 }, (_, i) => cand(`e${i}`, { x: 100 + i * 100, y: 100, width: 80, height: 30 })),
      m,
    );
    expect(new Set(labels.map((l) => l.color)).size).toBe(3);
    // Relative luminance low enough for white text at >= 4.5:1.
    for (const hex of LABEL_COLORS) {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      expect(1.05 / (luminance + 0.05), hex).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("lays out the same at devicePixelRatio 2: boxes follow the screenshot scale", () => {
    const m2 = fullMapping(1000, 700, 2);
    const { labels } = layoutLabels([cand("e1", { x: 100, y: 50, width: 200, height: 40 })], m2);
    expect(labels[0]!.box).toEqual({ x: 128, y: 64, width: 257, height: 51 });
    expect(labels[0]!.badge).toEqual({ x: 128, y: 64 - BADGE_HEIGHT, ...badgeSize(1) });
  });
});

describe("label text", () => {
  it("formats one line per label, with container when there is one", () => {
    const label = { label: 3, ref: "e41", role: "button", name: "Save", container: "Billing", box: { x: 0, y: 0, width: 1, height: 1 } };
    expect(formatLabelLine(label)).toBe('[3] ref=e41 button "Save" (container: Billing)');
    expect(formatLabelLine({ ...label, name: "", container: undefined })).toBe("[3] ref=e41 button");
    expect(formatLabelLine({ ...label, name: "x".repeat(200) })).toMatch(/"x{79}…"/);
  });

  it("heads the block with a count and how to act, and drops drawing details", () => {
    const { labels } = layoutLabels([cand("e7", { x: 10, y: 30, width: 80, height: 30 }, { container: "Cart" })], fullMapping(800, 600, 1));
    const plain = screenshotLabels(labels);
    expect(plain[0]).not.toHaveProperty("badge");
    expect(plain[0]).not.toHaveProperty("color");
    const text = formatLabels(plain, 4);
    expect(text.split("\n")).toEqual([
      expect.stringMatching(/^Labels \(1, 4 more in view unlabeled .*\)\. Act by ref, e\.g\. click with ref "e7"/),
      '[1] ref=e7 button "E7" (container: Cart)',
    ]);
    expect(formatLabels([])).toMatch(/no interactive elements in view/);
  });
});
