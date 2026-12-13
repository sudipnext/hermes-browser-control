import {
  ERROR_GUIDE,
  ErrorCodes,
  MAX_SCREENSHOT_PIXELS,
  MethodError,
  type LabelCandidate,
} from "@hermes-browser-control/shared";
import { describe, expect, it } from "vitest";
import type { DebuggerSessions } from "../src/debugger.js";
import type { DrawState, EnsureDrawingOptions } from "../src/drawing.js";
import { InputController, NOT_DRAWING_NOTE } from "../src/input.js";
import { bytesToBase64, imageMimeType, type ImageJob } from "../src/screenshot-image.js";

/** Just enough of a PNG for imageDimensions: signature + IHDR. */
function pngHeader(width: number, height: number): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytesToBase64(bytes);
}

/** Just enough of a JPEG for imageDimensions: SOI + SOF0. */
function jpegHeader(width: number, height: number): string {
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  return bytesToBase64(bytes);
}

const never = () => new Promise<never>(() => {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Shot = { data: string };
type CaptureParams = { format?: string; quality?: number; optimizeForSpeed?: boolean };

interface Setup {
  /** CSS viewport (scrollbars excluded). */
  css?: { width: number; height: number };
  dpr?: number;
  visibility?: string;
  /** Captured image size; defaults to the viewport plus 15 CSS px of scrollbar. */
  captured?: { width: number; height: number };
  /** Answers the nth (from 1) Page.captureScreenshot; default: an image of `captured` size at once. */
  capture?: (params: CaptureParams, n: number, image: () => Shot) => Promise<Shot>;
  /** The viewport probe never answers. */
  measureHangs?: boolean;
  windowState?: string;
  /** Whether the tab is its window's active tab (default true). */
  active?: boolean;
  captureTimeoutMs?: number;
  drawKickMs?: number;
  /** Whether attaching brought up the debugging banner, and how long ago (ms). */
  banner?: { shown: boolean; attachedFor: number };
  /** Elements for labeled screenshots (CSS px); undefined: no label source. */
  labelCandidates?: LabelCandidate[];
  /** What ensureDrawing reports (default: no ensureDrawing at all). */
  draw?: DrawState;
}

function setup(s: Setup = {}) {
  const css = s.css ?? { width: 1000, height: 700 };
  const dpr = s.dpr ?? 2;
  const captured = s.captured ?? { width: (css.width + 15) * dpr, height: css.height * dpr };
  const sent: { method: string; params?: Record<string, unknown> }[] = [];
  const jobs: ImageJob[] = [];
  const issued: string[] = [];
  let captureCount = 0;
  const drawCalls: { tabId: number; options: EnsureDrawingOptions }[] = [];
  const sessions = {
    ensureAttached: async () => {},
    emulateFocus: async (tabId: number) => {
      sent.push({ method: "Emulation.setFocusEmulationEnabled", params: { tabId, enabled: true } });
    },
    attachedFor: () => s.banner?.attachedFor ?? 10_000,
    showedBanner: () => s.banner?.shown ?? false,
    send: async (_tabId: number, method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params });
      switch (method) {
        case "Page.getLayoutMetrics":
          if (s.measureHangs) return never();
          return { cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: css.width, clientHeight: css.height } };
        case "Runtime.evaluate":
          // The focused-field check before typing: nothing focused.
          if (String(params?.expression).includes("activeElement")) return { result: { value: null } };
          return { result: { value: { dpr, visibility: s.visibility ?? "visible" } } };
        case "Page.captureScreenshot": {
          const p = (params ?? {}) as CaptureParams;
          const image = () => ({
            data: p.format === "png" ? pngHeader(captured.width, captured.height) : jpegHeader(captured.width, captured.height),
          });
          captureCount++;
          return s.capture ? s.capture(p, captureCount, image) : image();
        }
        default:
          return {};
      }
    },
  } as unknown as DebuggerSessions;
  const input = new InputController({ resolveTab: async () => ({ id: 7 }) }, sessions, {
    captureTimeoutMs: s.captureTimeoutMs ?? 40,
    drawWaitMs: 10,
    drawKickMs: s.drawKickMs ?? 250,
    measureTimeoutMs: 50,
    tabView: async () => ({ active: s.active ?? true, windowState: s.windowState ?? "normal" }),
    ...(s.draw
      ? {
          ensureDrawing: async (tabId: number, options: EnsureDrawingOptions) => {
            drawCalls.push({ tabId, options });
            return s.draw!;
          },
        }
      : {}),
    processImage: async (job) => {
      jobs.push(job);
      return `out-${job.width}x${job.height}`;
    },
    ...(s.labelCandidates
      ? { labelSource: async () => ({ candidates: s.labelCandidates!, issue: (refs: string[]) => issued.push(...refs) }) }
      : {}),
  });
  const captures = () => sent.filter((c) => c.method === "Page.captureScreenshot");
  const draws = () => captures().filter((c) => c.params?.quality === 1);
  const emulation = () => sent.filter((c) => c.method.startsWith("Emulation."));
  return { input, sent, jobs, issued, captures, draws, emulation, drawCalls };
}

// 1000x700 CSS at DPR 2 = 2000x1400 device px = 2.8 MP; scaled by
// sqrt(1.15 / 2.8) to fit the token budget: 1282x897.
const FULL = { width: 1282, height: 897 };

describe("InputController.screenshot", () => {
  it("captures a JPEG of the whole view without a clip, then scales it to the token budget", async () => {
    const t = setup();
    const shot = await t.input.screenshot({});
    expect(t.captures()).toEqual([
      { method: "Page.captureScreenshot", params: { format: "jpeg", quality: 80, fromSurface: true, optimizeForSpeed: true } },
    ]);
    expect(t.emulation()).toEqual([]);
    // The 15 px scrollbar is cropped off.
    expect(t.jobs).toEqual([
      expect.objectContaining({ crop: { x: 0, y: 0, width: 2000, height: 1400 }, ...FULL, format: "jpeg", quality: 80 }),
    ]);
    expect(imageMimeType(t.jobs[0]!.image)).toBe("image/jpeg");
    expect(FULL.width * FULL.height).toBeLessThanOrEqual(MAX_SCREENSHOT_PIXELS);
    expect(shot).toMatchObject({
      tabId: 7,
      data: `out-${FULL.width}x${FULL.height}`,
      format: "jpeg",
      ...FULL,
      scale: 1.282, // image px per CSS px
      viewport: { width: 1000, height: 700 },
      devicePixelRatio: 2,
    });
  });

  it("captures a PNG when asked for one", async () => {
    const t = setup();
    await t.input.screenshot({ format: "png" });
    expect(t.captures()[0]!.params).toEqual({ format: "png", fromSurface: true });
    expect(imageMimeType(t.jobs[0]!.image)).toBe("image/png");
  });

  it("keeps click coordinates in the screenshot's frame", async () => {
    const t = setup();
    await t.input.screenshot({});
    expect(t.emulation()).toEqual([]);
    // The centre and the far corner of the image are the viewport's.
    const centre = await t.input.click({ x: FULL.width / 2, y: FULL.height / 2 });
    expect(centre.x).toBeCloseTo(500, 0);
    expect(centre.y).toBeCloseTo(350, 0);
    const corner = await t.input.click({ x: FULL.width, y: FULL.height });
    expect(corner.x).toBeCloseTo(1000, 0);
    expect(corner.y).toBeCloseTo(700, 0);
    // Input turns on focus emulation, so the tab behaves as focused; screenshots don't.
    expect(t.emulation().length).toBeGreaterThan(0);
  });

  it("crops a region from the device-pixel capture at the viewport origin, ignoring page scroll", async () => {
    const t = setup();
    const full = await t.input.screenshot({});
    // 100 CSS px in image px.
    const u = full.scale;
    const shot = await t.input.screenshot({ format: "png", region: { x: 100 * u, y: 100 * u, width: 100 * u, height: 50 * u } });
    expect(t.captures()).toHaveLength(2);
    expect(t.captures().every((c) => c.params?.clip === undefined && c.params?.captureBeyondViewport === undefined)).toBe(true);
    expect(t.jobs[1]).toMatchObject({ crop: { x: 200, y: 200, width: 200, height: 100 }, width: 200, height: 100, format: "png" });
    expect(shot).toMatchObject({ width: 200, height: 100, scale: 2, viewport: { width: 1000, height: 700 } });
  });

  it("caps a large region to the token budget", async () => {
    const t = setup();
    const full = await t.input.screenshot({});
    // 1000x500 CSS px: 2000x1000 device px, 2 MP.
    const shot = await t.input.screenshot({ region: { x: 0, y: 0, width: 1000 * full.scale, height: 500 * full.scale } });
    expect(t.jobs[1]!.crop).toEqual({ x: 0, y: 0, width: 2000, height: 1000 });
    expect(shot.width * shot.height).toBeLessThanOrEqual(MAX_SCREENSHOT_PIXELS);
    expect(shot.width / shot.height).toBeCloseTo(2, 2);
  });

  it("returns Chrome's image untouched when no crop or scale is needed", async () => {
    for (const format of ["png", "jpeg"] as const) {
      const t = setup({ css: { width: 800, height: 600 }, dpr: 1, captured: { width: 800, height: 600 } });
      const shot = await t.input.screenshot({ format });
      expect(t.jobs).toEqual([]);
      const data = format === "png" ? pngHeader(800, 600) : jpegHeader(800, 600);
      expect(shot).toMatchObject({ data, format, width: 800, height: 600, scale: 1 });
    }
  });

  describe("hidden tabs", () => {
    it("wakes a hidden tab with a throwaway capture, then takes the real one", async () => {
      // Like Chrome: a hidden tab's capture only answers once another capture request arrives.
      const waiting: (() => void)[] = [];
      const t = setup({
        visibility: "hidden",
        capture: (_p, _n, image) => {
          for (const wake of waiting.splice(0)) wake();
          return new Promise((r) => waiting.push(() => r(image())));
        },
      });
      // The real capture answers once something else asks; a later throwaway or retry would.
      const shot = t.input.screenshot({});
      await sleep(25);
      expect(t.draws()).toHaveLength(1);
      expect(t.draws()[0]!.params).toEqual({ format: "jpeg", quality: 1, fromSurface: true, optimizeForSpeed: true });
      expect(t.captures()[1]!.params).toMatchObject({ format: "jpeg", quality: 80 });
      await expect(shot).resolves.toMatchObject({ tabId: 7, ...FULL });
    });

    it("takes the real capture as soon as the throwaway one answers", async () => {
      const t = setup({ visibility: "hidden" });
      const started = Date.now();
      await t.input.screenshot({});
      expect(t.captures().map((c) => c.params?.quality)).toEqual([1, 80]);
      expect(Date.now() - started).toBeLessThan(40);
    });

    it("keeps asking a hidden tab to draw while the real capture is outstanding", async () => {
      // Like Chrome: a pending capture answers once a later capture request makes the tab draw.
      const waiting: (() => void)[] = [];
      const t = setup({
        visibility: "hidden",
        captureTimeoutMs: 1_000,
        drawKickMs: 20,
        capture: (p, n, image) => {
          if (n <= 2) return new Promise((r) => waiting.push(() => r(image())));
          for (const wake of waiting.splice(0)) wake();
          return p.quality === 1 ? Promise.resolve(image()) : never();
        },
      });
      const started = Date.now();
      await expect(t.input.screenshot({})).resolves.toMatchObject(FULL);
      // Answered by the first kick, long before the 1 s attempt timeout.
      expect(Date.now() - started).toBeLessThan(500);
      expect(t.draws().length).toBeGreaterThanOrEqual(2);
      // And the kicks stop once it answered.
      const after = t.captures().length;
      await sleep(60);
      expect(t.captures()).toHaveLength(after);
    });

    it("doesn't kick a visible tab", async () => {
      const t = setup({ captureTimeoutMs: 1_000, drawKickMs: 5, capture: (_p, _n, image) => sleep(40).then(image) });
      await t.input.screenshot({});
      expect(t.draws()).toEqual([]);
    });

    it("doesn't wait on a throwaway capture that never answers", async () => {
      const t = setup({ visibility: "hidden", capture: (p, _n, image) => (p.quality === 1 ? never() : Promise.resolve(image())) });
      await expect(t.input.screenshot({})).resolves.toMatchObject(FULL);
      expect(t.draws()).toHaveLength(1);
    });

    it("treats a background tab as hidden even when the page says it's visible (focus emulation)", async () => {
      const t = setup({ visibility: "visible", active: false });
      await t.input.screenshot({});
      expect(t.draws()).toHaveLength(1);
    });

    it("treats a tab in a minimized window as hidden", async () => {
      const t = setup({ visibility: "visible", windowState: "minimized" });
      await t.input.screenshot({});
      expect(t.draws()).toHaveLength(1);
    });

    it("skips the throwaway capture for a visible tab", async () => {
      const t = setup({ visibility: "visible" });
      await t.input.screenshot({});
      expect(t.draws()).toEqual([]);
    });
  });

  describe("retries", () => {
    it("retries a capture that times out", async () => {
      const t = setup({ capture: (_p, n, image) => (n === 1 ? never() : Promise.resolve(image())) });
      await expect(t.input.screenshot({})).resolves.toMatchObject(FULL);
      expect(t.captures()).toHaveLength(2);
    });

    it("takes an earlier attempt's late answer", async () => {
      // The first attempt answers only after the second request arrives, and the second never does.
      let wake: (() => void) | undefined;
      const t = setup({
        capture: (_p, n, image) => {
          if (n === 1) return new Promise((r) => (wake = () => r(image())));
          wake?.();
          return never();
        },
      });
      await expect(t.input.screenshot({})).resolves.toMatchObject(FULL);
      expect(t.captures()).toHaveLength(2);
    });

    it("retries a capture Chrome fails", async () => {
      const t = setup({
        capture: (_p, n, image) =>
          n === 1
            ? Promise.reject(new MethodError(ErrorCodes.Internal, "Page.captureScreenshot failed: Unable to capture screenshot"))
            : Promise.resolve(image()),
      });
      await expect(t.input.screenshot({})).resolves.toMatchObject(FULL);
      expect(t.captures()).toHaveLength(2);
    });

    it("doesn't retry when the tab went away", async () => {
      const gone = new MethodError(ErrorCodes.TabNotFound, "tab 7 went away during Page.captureScreenshot");
      const t = setup({ capture: () => Promise.reject(gone) });
      await expect(t.input.screenshot({})).rejects.toBe(gone);
      expect(t.captures()).toHaveLength(1);
    });

    it("reports Chrome's error when every attempt fails outright", async () => {
      const t = setup({
        capture: () => Promise.reject(new MethodError(ErrorCodes.Internal, "Page.captureScreenshot failed: boom")),
      });
      await expect(t.input.screenshot({})).rejects.toMatchObject({ code: ErrorCodes.Internal, message: /boom/ });
      expect(t.captures()).toHaveLength(3);
    });

    it("fails with tab_hidden and a next step after three attempts that never complete", async () => {
      const t = setup({ capture: never });
      const started = Date.now();
      const err = await t.input.screenshot({}).catch((e: unknown) => e);
      const elapsed = Date.now() - started;
      expect(err).toBeInstanceOf(MethodError);
      expect(err).toMatchObject({ code: ErrorCodes.TabHidden });
      expect((err as Error).message).toMatch(/no frame of tab 7/);
      expect(ERROR_GUIDE.tab_hidden.next).toMatch(/try the screenshot once more.*bring the window to the front/i);
      expect(t.captures()).toHaveLength(3);
      // Three 40 ms attempts, not one long wait.
      expect(elapsed).toBeGreaterThanOrEqual(110);
      expect(elapsed).toBeLessThan(1_000);
    });

    it("fails with window_minimized when the window is minimized", async () => {
      const t = setup({ visibility: "hidden", capture: never, windowState: "minimized" });
      const err = await t.input.screenshot({}).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: ErrorCodes.WindowMinimized });
      expect((err as Error).message).toMatch(/minimized window/);
      expect(ERROR_GUIDE.window_minimized.next).toMatch(/restore the window.*read_page/);
    });
  });

  describe("a tab Chrome isn't drawing", () => {
    it("checks before capturing, without asking to switch tabs", async () => {
      const t = setup({ draw: { drawing: true, focusedWindow: false } });
      const shot = await t.input.screenshot({});
      expect(t.drawCalls).toEqual([{ tabId: 7, options: { activate: false } }]);
      expect(shot.focusedWindow).toBeUndefined();
    });

    it("reports that the window was brought to the front", async () => {
      const t = setup({ draw: { drawing: true, focusedWindow: true } });
      await expect(t.input.screenshot({})).resolves.toMatchObject({ ...FULL, focusedWindow: true });
      const u = FULL.width / 1000;
      await expect(t.input.screenshot({ region: { x: 0, y: 0, width: 100 * u, height: 100 * u } })).resolves.toMatchObject({
        focusedWindow: true,
      });
    });

    it("fails fast with not_drawing when the window still doesn't draw", async () => {
      const t = setup({ draw: { drawing: false, focusedWindow: true } });
      const err = await t.input.screenshot({}).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: ErrorCodes.NotDrawing });
      expect((err as Error).message).toMatch(/isn't drawing tab 7.*after Hermes asked to bring it to the front.*show the browser window/);
      expect(t.captures()).toEqual([]);
    });

    it("says so when the window couldn't be raised at all", async () => {
      const t = setup({ draw: { drawing: false, focusedWindow: false } });
      const err = await t.input.screenshot({}).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: ErrorCodes.NotDrawing, message: /Hermes couldn't bring it to the front/ });
    });

    it("captures as before when the check can't tell (background tab)", async () => {
      const t = setup({ active: false, draw: { drawing: null, focusedWindow: false } });
      await expect(t.input.screenshot({})).resolves.toMatchObject(FULL);
      expect(t.draws()).toHaveLength(1);
    });

    it("gets the tab drawn before every kind of input, asking to activate it", async () => {
      const t = setup({ draw: { drawing: true, focusedWindow: true } });
      await t.input.screenshot({});
      const results = [
        await t.input.click({ x: 10, y: 10 }),
        await t.input.mouseMove({ x: 10, y: 10 }),
        await t.input.drag({ fromX: 10, fromY: 10, toX: 20, toY: 20, steps: 1 }),
        await t.input.scroll({ x: 10, y: 10, deltaY: 100 }),
        await t.input.type({ text: "hi" }),
        await t.input.key({ keys: "Enter" }),
      ];
      expect(t.drawCalls.slice(1).map((c) => c.options)).toEqual(Array(6).fill({ activate: true }));
      for (const result of results) expect(result).toMatchObject({ tabId: 7, focusedWindow: true });
      for (const result of results) expect(result).not.toHaveProperty("note");
    });

    it("still delivers input when the tab doesn't draw, with a note", async () => {
      const t = setup({ draw: { drawing: false, focusedWindow: true } });
      await t.input.screenshot({}).catch(() => {});
      // No screenshot geometry yet: click by measuring.
      const click = await t.input.click({ x: 10, y: 10 });
      expect(click).toMatchObject({ note: NOT_DRAWING_NOTE, focusedWindow: true });
      expect(t.sent.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(true);
      await expect(t.input.key({ keys: "Enter" })).resolves.toMatchObject({ note: NOT_DRAWING_NOTE });
    });

    it("adds nothing to input results when the tab draws", async () => {
      const t = setup({ draw: { drawing: true, focusedWindow: false } });
      await t.input.screenshot({});
      expect(await t.input.click({ x: 10, y: 10 })).toEqual({ tabId: 7, x: expect.any(Number), y: expect.any(Number) });
    });
  });

  describe("timing", () => {
    it("fails with page_unresponsive when the viewport probe hangs", async () => {
      const t = setup({ measureHangs: true });
      await expect(t.input.screenshot({})).rejects.toMatchObject({ code: ErrorCodes.PageUnresponsive });
      expect(t.captures()).toEqual([]);
    });

    it("waits for the viewport to settle only right after the debugging banner appeared", async () => {
      const banner = setup({ banner: { shown: true, attachedFor: 400 } });
      let started = Date.now();
      await banner.input.screenshot({});
      expect(Date.now() - started).toBeGreaterThanOrEqual(90);

      const noBanner = setup({ banner: { shown: false, attachedFor: 0 } });
      started = Date.now();
      await noBanner.input.screenshot({});
      expect(Date.now() - started).toBeLessThan(80);
    });
  });

  describe("labels", () => {
    const save: LabelCandidate = { ref: "e41", role: "button", name: "Save", container: "Billing", box: { x: 100, y: 50, width: 200, height: 40 } };
    const below: LabelCandidate = { ref: "e7", role: "link", name: "Below", box: { x: 10, y: 900, width: 50, height: 20 } };

    it("maps element boxes through the screenshot's scale at devicePixelRatio 2 and draws them on the image", async () => {
      const t = setup({ labelCandidates: [save, below] });
      const shot = await t.input.screenshot({ labels: true });
      // 1.282 image px per CSS px: (100, 50, 200, 40) -> edges 128.2, 64.1, 384.6, 115.4.
      const box = { x: 128, y: 64, width: 257, height: 51 };
      expect(shot.labels).toEqual([{ label: 1, ref: "e41", role: "button", name: "Save", container: "Billing", box }]);
      expect(shot.labelsOmitted).toBe(0);
      expect(t.jobs).toHaveLength(1);
      expect(t.jobs[0]).toMatchObject({ ...FULL, labels: [{ label: 1, ref: "e41", box, color: expect.any(String) }] });
      // The refs on the image count as shown to the agent.
      expect(t.issued).toEqual(["e41"]);
    });

    it("draws labels even when the capture needs no scaling (devicePixelRatio 1)", async () => {
      const t = setup({ css: { width: 800, height: 600 }, dpr: 1, captured: { width: 800, height: 600 }, labelCandidates: [save] });
      const shot = await t.input.screenshot({ format: "png", labels: true });
      expect(shot.scale).toBe(1);
      expect(t.jobs).toHaveLength(1);
      expect(t.jobs[0]).toMatchObject({ width: 800, height: 600, crop: { x: 0, y: 0, width: 800, height: 600 } });
      expect(t.jobs[0]!.labels![0]!.box).toEqual(save.box);
      expect(shot.data).toBe("out-800x600");
    });

    it("maps boxes relative to a region and its zoom", async () => {
      const t = setup({ css: { width: 800, height: 600 }, dpr: 2, labelCandidates: [save] });
      const full = await t.input.screenshot({});
      // The region (full-screenshot px) covers CSS (50, 25)-(450, 225), rendered at device resolution (2x).
      const region = { x: 50 * full.scale, y: 25 * full.scale, width: 400 * full.scale, height: 200 * full.scale };
      const shot = await t.input.screenshot({ region, labels: true });
      expect(shot.scale).toBeCloseTo(2, 2);
      expect(shot.labels![0]!.box).toEqual({ x: 100, y: 50, width: 400, height: 80 });
    });

    it("leaves labels out unless asked", async () => {
      const t = setup({ labelCandidates: [save] });
      const shot = await t.input.screenshot({});
      expect(shot).not.toHaveProperty("labels");
      expect(t.jobs[0]).not.toHaveProperty("labels");
      expect(t.issued).toEqual([]);
    });

    it("rejects labels that aren't a boolean, and labels without a label source", async () => {
      await expect(setup({ labelCandidates: [] }).input.screenshot({ labels: "yes" })).rejects.toMatchObject({
        code: ErrorCodes.InvalidParams,
      });
      await expect(setup().input.screenshot({ labels: true })).rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
    });
  });
});
