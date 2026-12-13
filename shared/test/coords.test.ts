import { describe, expect, it } from "vitest";
import {
  MAX_SCREENSHOT_PIXELS,
  MAX_SCREENSHOT_SIDE,
  fitScale,
  cssToScreenshot,
  imageScale,
  imageSize,
  inScreenshot,
  planScreenshot,
  regionScale,
  screenshotRectToCss,
  screenshotToCss,
} from "../src/coords.js";

/** Only the long-side limit, so these tests check the coordinate math in round numbers. */
const NO_AREA_LIMIT = Number.POSITIVE_INFINITY;
const sideOnly = (w: number, h: number, dpr: number) => planScreenshot(w, h, dpr, MAX_SCREENSHOT_SIDE, NO_AREA_LIMIT);

describe("planScreenshot", () => {
  it("keeps small viewports at device resolution", () => {
    const plan = planScreenshot(800, 600, 1);
    expect(plan).toEqual({ cssWidth: 800, cssHeight: 600, devicePixelRatio: 1, downscale: 1, width: 800, height: 600 });
  });

  it("downscales so the long side is at most 1568 px", () => {
    const plan = sideOnly(1920, 1080, 1);
    expect(plan.width).toBe(MAX_SCREENSHOT_SIDE);
    expect(plan.height).toBe(882); // 1080 * 1568 / 1920 = 882
    expect(plan.downscale).toBeCloseTo(1568 / 1920);
  });

  it("accounts for devicePixelRatio", () => {
    // 1280x800 CSS at 2x is 2560x1600 device px; long side 2560 -> 1568.
    const plan = sideOnly(1280, 800, 2);
    expect(plan.width).toBe(1568);
    expect(plan.height).toBe(980);
    expect(imageScale(plan)).toBeCloseTo(1568 / 1280);
  });

  it("handles portrait viewports and a custom limit", () => {
    const plan = planScreenshot(400, 2000, 1.5, 1000);
    expect(plan.height).toBe(1000);
    expect(plan.width).toBe(200);
  });

  it("treats a bogus devicePixelRatio as 1", () => {
    expect(planScreenshot(100, 100, 0).devicePixelRatio).toBe(1);
    expect(planScreenshot(100, 100, Number.NaN).devicePixelRatio).toBe(1);
  });
});

describe("screenshotToCss", () => {
  it("is the identity at 1x with no downscale", () => {
    const g = planScreenshot(800, 600, 1);
    expect(screenshotToCss(123, 456, g)).toEqual({ x: 123, y: 456 });
  });

  it("undoes the downscale", () => {
    const g = sideOnly(1920, 1080, 1);
    // The screenshot's far corner is the viewport's far corner.
    expect(screenshotToCss(1568, 882, g)).toEqual({ x: 1920, y: 1080 });
    expect(screenshotToCss(784, 441, g)).toEqual({ x: 960, y: 540 });
  });

  it("undoes devicePixelRatio and downscale together", () => {
    const g = sideOnly(1280, 800, 2);
    expect(screenshotToCss(1568, 980, g)).toEqual({ x: 1280, y: 800 });
    expect(screenshotToCss(784, 490, g)).toEqual({ x: 640, y: 400 });
  });

  it("maps a HiDPI screenshot that needs no downscale", () => {
    // 600x400 CSS at 2x = 1200x800 image, under the limit.
    const g = planScreenshot(600, 400, 2);
    expect(imageSize(g)).toEqual({ width: 1200, height: 800 });
    expect(screenshotToCss(300, 200, g)).toEqual({ x: 150, y: 100 });
  });

  it("round-trips with cssToScreenshot", () => {
    const g = planScreenshot(1366, 768, 1.25);
    const css = screenshotToCss(500, 300, g);
    const back = cssToScreenshot(css.x, css.y, g);
    expect(back.x).toBeCloseTo(500, 1);
    expect(back.y).toBeCloseTo(300, 1);
  });

  it("rejects non-finite coordinates", () => {
    const g = planScreenshot(800, 600, 1);
    expect(() => screenshotToCss(Number.NaN, 1, g)).toThrow(RangeError);
  });
});

describe("inScreenshot", () => {
  it("checks against the image size", () => {
    const g = sideOnly(1920, 1080, 1);
    expect(inScreenshot(0, 0, g)).toBe(true);
    expect(inScreenshot(1568, 882, g)).toBe(true);
    expect(inScreenshot(1569, 10, g)).toBe(false);
    expect(inScreenshot(-1, 10, g)).toBe(false);
  });
});

describe("screenshotRectToCss", () => {
  it("maps and clamps a region to the viewport", () => {
    const g = sideOnly(1280, 800, 2); // scale 1.225
    const css = screenshotRectToCss({ x: 784, y: 490, width: 2000, height: 2000 }, g);
    expect(css).toEqual({ x: 640, y: 400, width: 640, height: 400 });
  });

  it("returns an empty rect for a region off the screenshot", () => {
    const g = planScreenshot(800, 600, 1);
    const css = screenshotRectToCss({ x: 900, y: 0, width: 50, height: 50 }, g);
    expect(css.width).toBe(0);
  });
});

describe("regionScale", () => {
  it("renders small regions at device resolution", () => {
    expect(regionScale(200, 100, 2)).toBe(2);
  });

  it("caps large regions at the long-side limit", () => {
    expect(regionScale(1000, 500, 2, MAX_SCREENSHOT_SIDE, NO_AREA_LIMIT)).toBeCloseTo(1.568);
  });

  it("caps large regions at the area limit", () => {
    // 1000x500 CSS at 2x = 2000x1000 device px = 2 MP; sqrt(1.15 / 2) = 0.758.
    const s = regionScale(1000, 500, 2);
    expect(s).toBeCloseTo(2 * Math.sqrt(MAX_SCREENSHOT_PIXELS / 2_000_000), 2);
    expect(Math.round(1000 * s) * Math.round(500 * s)).toBeLessThanOrEqual(MAX_SCREENSHOT_PIXELS);
  });
});

describe("screenshot token budget", () => {
  it("keeps the area at most ~1.15 MP after rounding", () => {
    for (const [w, h, dpr] of [
      [1920, 1080, 1],
      [1280, 800, 2],
      [1000, 700, 2],
      [1366, 768, 1.25],
      [1512, 982, 2],
      [2560, 1440, 1],
      [390, 844, 3],
    ] as const) {
      const plan = planScreenshot(w, h, dpr);
      expect(plan.width * plan.height, `${w}x${h}@${dpr}`).toBeLessThanOrEqual(MAX_SCREENSHOT_PIXELS);
      expect(Math.max(plan.width, plan.height)).toBeLessThanOrEqual(MAX_SCREENSHOT_SIDE);
      // Uses the budget: within 0.5% of it, or capped by the long side.
      const capped = Math.max(plan.width, plan.height) === MAX_SCREENSHOT_SIDE;
      if (!capped) expect(plan.width * plan.height).toBeGreaterThan(MAX_SCREENSHOT_PIXELS * 0.995);
    }
  });

  it("scales a 1920x1080 viewport to 1430x804 and maps the corner back", () => {
    const g = planScreenshot(1920, 1080, 1);
    expect(imageSize(g)).toEqual({ width: 1430, height: 804 });
    const corner = screenshotToCss(1430, 804, g);
    expect(corner.x).toBeCloseTo(1920, 0);
    expect(corner.y).toBeCloseTo(1080, 0);
  });

  it("keeps an image already within budget as is", () => {
    expect(fitScale(1000, 1000, MAX_SCREENSHOT_SIDE, MAX_SCREENSHOT_PIXELS)).toBe(1);
    expect(planScreenshot(1000, 700, 1)).toMatchObject({ width: 1000, height: 700, downscale: 1 });
  });

  it("handles a tall portrait viewport by its long side", () => {
    const plan = planScreenshot(400, 3000, 1);
    expect(plan.height).toBe(MAX_SCREENSHOT_SIDE);
    expect(plan.width).toBe(209);
  });

  it("returns 1 for an empty image", () => {
    expect(fitScale(0, 100, MAX_SCREENSHOT_SIDE, MAX_SCREENSHOT_PIXELS)).toBe(1);
  });
});
