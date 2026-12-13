// Screenshots and input over CDP. Every method resolves its tab through the
// TabController (Hermes group only), then talks to it via DebuggerSessions.
import {
  ErrorCodes,
  KeyParseError,
  MAX_SCREENSHOT_PIXELS,
  MAX_SCREENSHOT_SIDE,
  MethodError,
  POINTER_MESSAGE_TYPE,
  comboToKeyEvents,
  imageScale,
  imageSize,
  layoutLabels,
  screenshotLabels,
  parseKeySequence,
  parseModifiers,
  planScreenshot,
  regionScale,
  screenshotRectToCss,
  screenshotToCss,
  sensitiveFieldReason,
  type FieldDescriptor,
  type ClickParams,
  type DragParams,
  type ImageFormat,
  type InputResult,
  type KeyParams,
  type LabelCandidate,
  type ImageMapping,
  type PlacedLabel,
  type MouseButton,
  type PointParams,
  type PointerAction,
  type PointerMessage,
  type PointerResult,
  type Rect,
  type ScreenGeometry,
  type ScreenshotParams,
  type ScreenshotResult,
  type ScrollParams,
  type TypeParams,
} from "@hermes-browser-control/shared";
import type { DebuggerSessions } from "./debugger.js";
import type { DrawState, EnsureDrawingOptions } from "./drawing.js";
import { imageDimensions } from "./image-size.js";
import { processImage, type ImageProcessor } from "./screenshot-image.js";

export interface TabResolver {
  resolveTab(tabId: unknown): Promise<{ id?: number }>;
}

/** Resolves element refs from read_page to viewport points (CSS px). */
export interface RefResolver {
  /** reResolved: the ref's element had been replaced and the ref was matched to the replacement. */
  refPoint(
    tabId: number,
    ref: unknown,
    options?: { scroll?: boolean },
  ): Promise<{ x: number; y: number; reResolved?: string }>;
  /**
   * The point to act on for a target ({ text, role, label... }) after the
   * actionability checks; pointer: false skips the enabled/covered checks.
   */
  targetPoint?(
    tabId: number,
    target: unknown,
    options?: { scroll?: boolean; pointer?: boolean; what?: string },
  ): Promise<{ x: number; y: number; ref?: string; role: string; name: string }>;
}

/** The elements a labeled screenshot may number, and how to mark the numbered refs as shown to the agent. */
export interface LabelSource {
  candidates: LabelCandidate[];
  issue(refs: string[]): void;
}

export interface TabView {
  active?: boolean;
  /** "normal", "minimized", "maximized", "fullscreen" */
  windowState?: string;
}

export interface InputControllerOptions {
  /** Element refs; without it, only x/y coordinates are accepted. */
  refs?: RefResolver;
  /**
   * Delivers pointer events to the tab's content side (the overlay);
   * resolves when the pointer has arrived, so the input lands with it.
   */
  notifyPointer?: (tabId: number, message: PointerMessage) => void | Promise<void>;
  /**
   * Hides the tab's overlay so it stays out of screenshots; resolves once it
   * is hidden, to a function that shows it again.
   */
  hideOverlay?: (tabId: number) => Promise<() => void>;
  /**
   * Lets the agent's mouse events through the overlay's control bar, so a
   * click meant for the page under the bar reaches the page; resolves once
   * in effect, to a function that ends it.
   */
  passOverlay?: (tabId: number) => Promise<() => void>;
  /** Long-side limit for screenshots (default 1568). */
  maxScreenshotSide?: number;
  /** Area limit for screenshots (default ~1.15 megapixels). */
  maxScreenshotPixels?: number;
  /** How long one Page.captureScreenshot attempt may take (default 2 s). */
  captureTimeoutMs?: number;
  /** Capture attempts before giving up (default 3). */
  captureAttempts?: number;
  /** How long the throwaway capture of a hidden tab runs before the real one starts (default 150 ms). */
  drawWaitMs?: number;
  /** How often to repeat the throwaway capture while a hidden tab's real one is outstanding (default 250 ms; 0: never). */
  drawKickMs?: number;
  /** How long reading the viewport may take (default 5 s). */
  measureTimeoutMs?: number;
  /**
   * Whether the tab is the active one in its window, and the window's state
   * (chrome.tabs / chrome.windows). The page can't tell: with focus emulation
   * on, a background tab's document.visibilityState reads "visible".
   */
  tabView?: (tabId: number) => Promise<TabView>;
  /** Crops, scales and encodes the captured image (default: OffscreenCanvas). */
  processImage?: ImageProcessor;
  /** Interactive elements in view with their refs (read_page's), for labeled screenshots. */
  labelSource?: (tabId: number) => Promise<LabelSource>;
  /**
   * Makes sure Chrome draws the tab, bringing its window to the front if it
   * doesn't (DrawingGuard.ensure). Called before screenshots and input.
   */
  ensureDrawing?: (tabId: number, options: EnsureDrawingOptions) => Promise<DrawState>;
}

interface LayoutMetrics {
  cssVisualViewport: { clientWidth: number; clientHeight: number };
}

/** What measure() reads from the page. */
const VIEW_EXPRESSION = "({ dpr: window.devicePixelRatio, visibility: document.visibilityState })";

const BUTTON_BITS: Record<MouseButton, number> = { left: 1, right: 2, middle: 4 };
const DEFAULT_DRAG_STEPS = 10;
const MAX_DRAG_STEPS = 100;
const MAX_TEXT_LENGTH = 100_000;
/**
 * Attaching the first session shows Chrome's "started debugging this
 * browser" banner, which resizes the viewport a moment later. A screenshot
 * taken that soon after waits for the viewport size to settle first; later
 * attaches (banner already up) don't wait.
 */
const SETTLE_AFTER_BANNER_MS = 500;
/**
 * One capture attempt. Chrome only finishes a capture once the tab produces
 * a frame; a hidden tab may never do so on its own, but a later capture
 * request makes it draw, which is why we retry rather than wait longer.
 */
const CAPTURE_TIMEOUT_MS = 2_000;
const CAPTURE_ATTEMPTS = 3;
/** Pause before retrying a capture that failed outright (not one that timed out). */
const CAPTURE_RETRY_PAUSE_MS = 100;
/**
 * A hidden tab's first capture request makes Chrome start drawing it, but
 * that request itself may only complete seconds later (or never). A second
 * request shortly after gets the new frame at once. Issued back to back
 * they don't help, hence the short head start.
 */
const DRAW_WAIT_MS = 150;
/**
 * A hidden tab draws one frame per capture request, and the real capture
 * often misses it (the overlay being hidden for it is a DOM change that
 * wants another frame). Asking again every so often gets it through: in
 * Chrome 143 repeat captures of a background tab went from 0.2-2.1 s to
 * 0.2-0.35 s with this (measured).
 */
const DRAW_KICK_MS = 250;
const MEASURE_TIMEOUT_MS = 5_000;
/** The throwaway capture that makes a hidden tab draw: smallest, fastest encoding. */
const DRAW_PARAMS = { format: "jpeg", quality: 1, fromSurface: true, optimizeForSpeed: true };

/**
 * Runs in the page: the focused element, looking through shadow roots and
 * same-origin frames, as a FieldDescriptor (null when nothing is focused).
 */
const FOCUSED_FIELD_EXPRESSION = `(() => {
  let el = document.activeElement;
  for (;;) {
    if (el && el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
      let inner = null;
      try { inner = el.contentDocument && el.contentDocument.activeElement; } catch (e) {}
      if (inner) { el = inner; continue; }
    }
    break;
  }
  if (!el || el === document.body) return null;
  return { tag: el.tagName.toLowerCase(), type: el.getAttribute("type"), autocomplete: el.getAttribute("autocomplete") };
})()`;

/** The error for typing into a password, card or one-time-code field. */
export function sensitiveFieldError(reason: string): MethodError {
  return new MethodError(
    ErrorCodes.SensitiveField,
    `Hermes doesn't type into ${reason}`,
  );
}

/** The error for acting on a ref whose element isn't on screen. */
export function outsideViewport(ref: string, box: { width: number; height: number }): MethodError {
  const sizeless = box.width <= 0 || box.height <= 0;
  return new MethodError(
    ErrorCodes.InvalidParams,
    `element ${ref} is not inside the viewport${sizeless ? " (it has no size)" : ""}`,
    undefined,
    {
      next: sizeless
        ? "It is probably hidden: call read_page again and pick a visible element."
        : "Scroll it into view with scroll, or call read_page again for a ref that is on screen.",
    },
  );
}

/** Output size in image px of a CSS rectangle at `scale` image px per CSS px. */
function outputSize(css: Rect, scale: number): { width: number; height: number } {
  return { width: Math.max(1, Math.round(css.width * scale)), height: Math.max(1, Math.round(css.height * scale)) };
}

/** The error for a capture that never completed: Chrome isn't drawing the tab. */
export function tabHiddenError(tabId: number, waitedMs: number): MethodError {
  return new MethodError(
    ErrorCodes.TabHidden,
    `Chrome drew no frame of tab ${tabId} within ${(waitedMs / 1000).toFixed(1)} s (its window may be covered, or ` +
      "the page is stalled)",
  );
}

/** The error for screenshotting a tab in a minimized window. */
export function windowMinimizedError(tabId: number): MethodError {
  return new MethodError(
    ErrorCodes.WindowMinimized,
    `tab ${tabId} is in a minimized window, where Chrome draws nothing, so it can't be screenshotted; ask the user ` +
      `to restore the window (Hermes tried to and it stayed minimized), or use read_page / get_text, which work while ` +
      "minimized",
  );
}

/** The error for screenshotting a tab Chrome doesn't draw even after Hermes tried to bring its window to the front. */
export function notDrawingError(tabId: number, focused: boolean): MethodError {
  return new MethodError(
    ErrorCodes.NotDrawing,
    `Chrome isn't drawing tab ${tabId}: its window is covered or off screen, and ` +
      (focused ? "it stayed that way after Hermes asked to bring it to the front" : "Hermes couldn't bring it to the front") +
      " (the window manager may refuse). Ask the user to show the browser window, then try again; read_page and " +
      "get_text work without it",
  );
}

/** Added to an input result when the tab isn't being drawn: the input works, but slowly. */
export const NOT_DRAWING_NOTE =
  "Chrome isn't drawing this tab (its window is covered and couldn't be brought to the front), so input is slow and " +
  "screenshots fail; ask the user to show the browser window";

function unresponsiveError(tabId: number, ms: number): MethodError {
  return new MethodError(
    ErrorCodes.PageUnresponsive,
    `the page in tab ${tabId} didn't report its viewport within ${ms / 1000} s (a script may be stuck)`,
  );
}

/** Resolves with `p`, or rejects with `error()` after `ms`. */
function within<T>(p: Promise<T>, ms: number, error: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(error()), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const TIMED_OUT = Symbol("timed out");

/**
 * The first of `promises` to resolve within `ms` (TIMED_OUT if none did);
 * rejects with the last error once all of them have rejected.
 */
function firstResolved<T>(promises: Promise<T>[], ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((r) => (timer = setTimeout(() => r(TIMED_OUT), ms)));
  const any = Promise.any(promises).catch((err: unknown) => {
    throw err instanceof AggregateError ? err.errors.at(-1) : err;
  });
  return Promise.race([any, timeout]).finally(() => clearTimeout(timer));
}

/** Capture failures worth another attempt: Chrome's own, not the tab going away or a dialog. */
function retryable(err: unknown): boolean {
  return !(err instanceof MethodError) || err.code === ErrorCodes.Internal;
}

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

function finite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${name} must be a number`);
  return value;
}

export class InputController {
  /** Geometry of the last full screenshot per tab: the frame agent coordinates refer to. */
  private readonly geometry = new Map<number, ScreenGeometry>();
  private readonly maxSide: number;
  private readonly maxPixels: number;

  constructor(
    private readonly tabs: TabResolver,
    private readonly sessions: DebuggerSessions,
    private readonly options: InputControllerOptions = {},
  ) {
    this.maxSide = options.maxScreenshotSide ?? MAX_SCREENSHOT_SIDE;
    this.maxPixels = options.maxScreenshotPixels ?? MAX_SCREENSHOT_PIXELS;
  }

  /** Drop per-tab state (tab closed, debugger detached). */
  forget(tabId: number): void {
    this.geometry.delete(tabId);
  }

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  /** Current viewport, DPR, the screenshot plan for it, and whether the tab is showing. */
  private async measure(tabId: number): Promise<{ geometry: ScreenGeometry; hidden: boolean }> {
    const [metrics, evaluated] = await Promise.all([
      this.sessions.send<LayoutMetrics>(tabId, "Page.getLayoutMetrics"),
      this.sessions.send<{ result?: { value?: { dpr?: unknown; visibility?: unknown } } }>(tabId, "Runtime.evaluate", {
        expression: VIEW_EXPRESSION,
        returnByValue: true,
      }),
    ]);
    const vv = metrics.cssVisualViewport;
    const value = evaluated.result?.value;
    const dpr = typeof value?.dpr === "number" ? value.dpr : 1;
    const plan = planScreenshot(vv.clientWidth, vv.clientHeight, dpr, this.maxSide, this.maxPixels);
    const { width: _w, height: _h, ...geometry } = plan;
    return { geometry, hidden: value?.visibility === "hidden" };
  }

  /**
   * measure(), bounded in time, after letting the viewport settle if this
   * session just brought up Chrome's debugging banner.
   */
  private async settledMeasure(tabId: number): ReturnType<InputController["measure"]> {
    await this.sessions.ensureAttached(tabId);
    if (this.sessions.showedBanner(tabId)) {
      const wait = SETTLE_AFTER_BANNER_MS - this.sessions.attachedFor(tabId);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    const ms = this.options.measureTimeoutMs ?? MEASURE_TIMEOUT_MS;
    const measured = this.measure(tabId);
    measured.catch(() => {});
    return within(measured, ms, () => unresponsiveError(tabId, ms));
  }

  private async tabView(tabId: number): Promise<TabView> {
    return (await this.options.tabView?.(tabId).catch(() => undefined)) ?? {};
  }

  /** ensureDrawing, or nothing checked when it isn't available or fails. */
  private async ensureDrawing(tabId: number, activate: boolean): Promise<DrawState> {
    const unchecked: DrawState = { drawing: null, focusedWindow: false };
    return (await this.options.ensureDrawing?.(tabId, { activate }).catch(() => undefined)) ?? unchecked;
  }

  /** Before input: get the tab drawn, and what to add to the result about it. */
  private async drawForInput(tabId: number): Promise<{ focusedWindow?: true; note?: string }> {
    const state = await this.ensureDrawing(tabId, true);
    return {
      ...(state.focusedWindow ? { focusedWindow: true as const } : {}),
      ...(state.drawing === false ? { note: NOT_DRAWING_NOTE } : {}),
    };
  }

  /** The geometry agent coordinates for this tab refer to. */
  private async currentGeometry(tabId: number): Promise<ScreenGeometry> {
    const known = this.geometry.get(tabId);
    if (known) return known;
    const { geometry } = await this.measure(tabId);
    this.geometry.set(tabId, geometry);
    return geometry;
  }

  /**
   * The viewport at device pixels, as base64 PNG or JPEG. No clip, no
   * captureBeyondViewport: either makes Chrome emulate a device and resize
   * the tab's view until the capture completes, which the user sees (and
   * which sticks if the tab never draws a frame).
   *
   * Chrome answers a capture once the tab draws a frame. A hidden tab
   * (background tab, covered window) doesn't draw on its own, so: first a
   * throwaway low-quality capture to wake it, then the real one, with more
   * throwaway captures every DRAW_KICK_MS while it is outstanding. Each
   * attempt gets a short timeout, and a retry, being a new capture request,
   * makes the tab draw again. Whichever outstanding real capture answers
   * first wins.
   */
  private async captureViewport(tabId: number, format: ImageFormat, quality: number, hidden: boolean): Promise<string> {
    const send = (params: object) => {
      const shot = this.sessions.send<{ data: string }>(tabId, "Page.captureScreenshot", params);
      shot.catch(() => {});
      return shot;
    };
    const params =
      format === "png"
        ? { format: "png", fromSurface: true }
        : { format: "jpeg", quality, fromSurface: true, optimizeForSpeed: true };
    const timeoutMs = this.options.captureTimeoutMs ?? CAPTURE_TIMEOUT_MS;
    const attempts = this.options.captureAttempts ?? CAPTURE_ATTEMPTS;
    const started = Date.now();
    if (hidden) await firstResolved([send(DRAW_PARAMS)], this.options.drawWaitMs ?? DRAW_WAIT_MS).catch(() => {});
    // While a hidden tab's real capture is outstanding, keep asking it to draw.
    const kickMs = this.options.drawKickMs ?? DRAW_KICK_MS;
    const kicker = hidden && kickMs > 0 ? setInterval(() => void send(DRAW_PARAMS), kickMs) : undefined;
    try {
      return await this.captureAttempts(tabId, send, params, timeoutMs, attempts, started);
    } finally {
      clearInterval(kicker);
    }
  }

  private async captureAttempts(
    tabId: number,
    send: (params: object) => Promise<{ data: string }>,
    params: object,
    timeoutMs: number,
    attempts: number,
    started: number,
  ): Promise<string> {
    const outstanding: Promise<{ data: string }>[] = [];
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      outstanding.push(send(params));
      try {
        const shot = await firstResolved(outstanding, timeoutMs);
        if (shot !== TIMED_OUT) return shot.data;
      } catch (err) {
        // Every capture so far failed outright.
        if (!retryable(err)) throw err;
        lastError = err;
        outstanding.length = 0;
        await new Promise((r) => setTimeout(r, CAPTURE_RETRY_PAUSE_MS));
      }
    }
    if ((await this.tabView(tabId)).windowState === "minimized") throw windowMinimizedError(tabId);
    if (lastError && outstanding.length === 0) throw lastError;
    throw tabHiddenError(tabId, Date.now() - started);
  }

  /**
   * Capture the viewport, crop it to `css` (CSS px from the viewport's
   * top-left) and scale that to `scale` image px per CSS px.
   */
  private async capture(
    tabId: number,
    format: ImageFormat,
    quality: number,
    hidden: boolean,
    dpr: number,
    css: Rect,
    scale: number,
    labels?: PlacedLabel[],
  ): Promise<{ data: string; width: number; height: number }> {
    const restore = (await this.options.hideOverlay?.(tabId).catch(() => undefined)) ?? (() => {});
    let image: string;
    try {
      image = await this.captureViewport(tabId, format, quality, hidden);
    } finally {
      restore();
    }
    const size = imageDimensions(image);
    if (!size) throw new MethodError(ErrorCodes.Internal, "Chrome returned an unreadable screenshot");
    // The capture includes the scrollbars; the CSS viewport doesn't.
    const x0 = clamp(Math.round(css.x * dpr), 0, size.width);
    const y0 = clamp(Math.round(css.y * dpr), 0, size.height);
    const x1 = clamp(Math.round((css.x + css.width) * dpr), 0, size.width);
    const y1 = clamp(Math.round((css.y + css.height) * dpr), 0, size.height);
    const crop = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    if (crop.width <= 0 || crop.height <= 0) {
      throw new MethodError(ErrorCodes.Internal, `Chrome's ${size.width}x${size.height} screenshot doesn't cover the viewport`);
    }
    const { width, height } = outputSize(css, scale);
    const whole = crop.width === size.width && crop.height === size.height;
    // Captured in the requested format already: send it as is when it needs no crop, scaling or labels.
    if (whole && width === size.width && height === size.height && !labels?.length) return { data: image, width, height };
    const job = { image, crop, width, height, format, quality, ...(labels?.length ? { labels } : {}) };
    const data = await (this.options.processImage ?? processImage)(job);
    return { data, width, height };
  }

  async screenshot(params: unknown): Promise<ScreenshotResult> {
    const p = (params ?? {}) as ScreenshotParams;
    const format: ImageFormat = p.format ?? "jpeg";
    if (format !== "jpeg" && format !== "png") throw invalid(`format must be jpeg or png`);
    const quality = p.quality === undefined ? 80 : Math.round(finite(p.quality, "quality"));
    if (quality < 1 || quality > 100) throw invalid("quality must be between 1 and 100");
    const tabId = await this.tabId(p);
    // A covered window draws nothing: bring it to the front. A background tab
    // is captured where it is, without switching tabs (see captureViewport).
    const draw = await this.ensureDrawing(tabId, false);
    if (draw.drawing === false) throw notDrawingError(tabId, draw.focusedWindow);
    const focused = draw.focusedWindow ? { focusedWindow: true } : {};
    const [{ geometry: measured, hidden: pageHidden }, view] = await Promise.all([
      this.settledMeasure(tabId),
      this.tabView(tabId),
    ]);
    const hidden = pageHidden || view.active === false || view.windowState === "minimized";
    const dpr = measured.devicePixelRatio;

    if (p.labels !== undefined && typeof p.labels !== "boolean") throw invalid("labels must be true or false");

    if (p.region === undefined) {
      const cssWidth = measured.cssWidth;
      const cssHeight = measured.cssHeight;
      const css = { x: 0, y: 0, width: cssWidth, height: cssHeight };
      const scale = dpr * measured.downscale;
      const labeled = p.labels ? await this.labels(tabId, css, scale) : undefined;
      const shot = await this.capture(tabId, format, quality, hidden, dpr, css, scale, labeled?.placed);
      // Map with the size actually produced, so rounding can't skew clicks.
      const geometry: ScreenGeometry = {
        ...measured,
        downscale: shot.width / (cssWidth * dpr),
      };
      this.geometry.set(tabId, geometry);
      return {
        tabId,
        data: shot.data,
        format,
        width: shot.width,
        height: shot.height,
        scale: round4(imageScale(geometry)),
        viewport: { width: cssWidth, height: cssHeight },
        devicePixelRatio: dpr,
        ...labeled?.result,
        ...focused,
      };
    }

    const region = p.region;
    for (const k of ["x", "y", "width", "height"] as const) finite(region[k], `region.${k}`);
    if (region.width <= 0 || region.height <= 0) throw invalid("region width and height must be positive");
    // Region coordinates are in the frame clicks use; zooming doesn't change it.
    const base = this.geometry.get(tabId) ?? measured;
    if (!this.geometry.has(tabId)) this.geometry.set(tabId, measured);
    const css = screenshotRectToCss(region, base);
    if (css.width <= 0 || css.height <= 0) {
      const { width, height } = imageSize(base);
      throw invalid(`region lies outside the screenshot (${width}x${height})`);
    }
    const scale = regionScale(css.width, css.height, dpr, this.maxSide, this.maxPixels);
    const labeled = p.labels ? await this.labels(tabId, css, scale) : undefined;
    const shot = await this.capture(tabId, format, quality, hidden, dpr, css, scale, labeled?.placed);
    return {
      tabId,
      data: shot.data,
      format,
      width: shot.width,
      height: shot.height,
      scale: round4(shot.width / css.width),
      viewport: { width: base.cssWidth, height: base.cssHeight },
      devicePixelRatio: dpr,
      region,
      ...labeled?.result,
      ...focused,
    };
  }

  /**
   * Number the interactive elements that will be on an image of the CSS
   * rectangle `css` at `scale` image px per CSS px. Measured before the
   * capture; the boxes are drawn onto the image afterwards, never in the page.
   */
  private async labels(
    tabId: number,
    css: Rect,
    scale: number,
  ): Promise<{ placed: PlacedLabel[]; result: Pick<ScreenshotResult, "labels" | "labelsOmitted"> }> {
    if (!this.options.labelSource) throw invalid("labeled screenshots are not available here; use read_page or find for refs");
    const source = await this.options.labelSource(tabId);
    const { width, height } = outputSize(css, scale);
    const mapping: ImageMapping = { originX: css.x, originY: css.y, scale, width, height };
    const { labels, omitted } = layoutLabels(source.candidates, mapping);
    source.issue(labels.map((l) => l.ref));
    return { placed: labels, result: { labels: screenshotLabels(labels), labelsOmitted: omitted } };
  }

  /** Map the agent's screenshot point to CSS pixels, rejecting points off the screenshot. */
  private async toCss(tabId: number, x: unknown, y: unknown, what = "point"): Promise<{ x: number; y: number }> {
    const sx = finite(x, `${what} x`);
    const sy = finite(y, `${what} y`);
    const g = await this.currentGeometry(tabId);
    const { width, height } = imageSize(g);
    if (sx < 0 || sy < 0 || sx > width || sy > height) {
      throw invalid(`${what} (${sx}, ${sy}) is outside the screenshot (${width}x${height})`);
    }
    return screenshotToCss(sx, sy, g);
  }

  /**
   * The CSS point for x/y (screenshot pixels), a ref (element centre,
   * scrolled into view unless scroll is false) or a target (resolved, then
   * checked: in view, visible, enabled, still, not covered).
   */
  private async point(
    tabId: number,
    x: unknown,
    y: unknown,
    ref: unknown,
    what = "point",
    scroll = true,
    target?: unknown,
    pointer = true,
  ): Promise<{ x: number; y: number; ref?: string; role?: string; name?: string; reResolved?: string }> {
    return resolvePoint(
      { x, y, ref, target, what, scroll, pointer },
      {
        ref: this.options.refs ? (r, o) => this.options.refs!.refPoint(tabId, r, o) : undefined,
        target: this.options.refs?.targetPoint ? (t, o) => this.options.refs!.targetPoint!(tabId, t, o) : undefined,
        xy: (px, py) => this.toCss(tabId, px, py, what),
      },
    );
  }

  /** Show the agent pointer moving to (x, y); resolves when it got there. */
  private async pointer(tabId: number, x: number, y: number, action: PointerAction): Promise<void> {
    try {
      await this.options.notifyPointer?.(tabId, { type: POINTER_MESSAGE_TYPE, x, y, action });
    } catch {
      // The overlay is cosmetic.
    }
  }

  private async mouse(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    await this.sessions.emulateFocus(tabId);
    return this.sessions.send(tabId, "Input.dispatchMouseEvent", params);
  }

  /** Run a sequence of mouse events with the overlay's control bar letting them through. */
  private async throughOverlay<T>(tabId: number, run: () => Promise<T>): Promise<T> {
    const restore = (await this.options.passOverlay?.(tabId).catch(() => undefined)) ?? (() => {});
    try {
      return await run();
    } finally {
      restore();
    }
  }

  async click(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as ClickParams;
    const button: MouseButton = p.button ?? "left";
    if (!(button in BUTTON_BITS)) throw invalid("button must be left, right or middle");
    const clickCount = p.clickCount ?? 1;
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) throw invalid("clickCount must be 1, 2 or 3");
    let modifiers: number;
    try {
      modifiers = parseModifiers(p.modifiers);
    } catch (err) {
      throw invalid((err as Error).message);
    }
    const tabId = await this.tabId(p);
    const drawn = await this.drawForInput(tabId);
    const at = await this.point(tabId, p.x, p.y, p.ref, "point", true, p.target);
    await this.press(tabId, at.x, at.y, button, clickCount, modifiers);
    return { tabId, ...at, ...drawn };
  }

  private async press(
    tabId: number,
    x: number,
    y: number,
    button: MouseButton,
    clickCount: number,
    modifiers: number,
  ): Promise<void> {
    await this.pointer(tabId, x, y, "click");
    await this.throughOverlay(tabId, async () => {
      await this.mouse(tabId, { type: "mouseMoved", x, y, modifiers });
      for (let n = 1; n <= clickCount; n++) {
        await this.mouse(tabId, { type: "mousePressed", x, y, button, buttons: BUTTON_BITS[button], clickCount: n, modifiers });
        await this.mouse(tabId, { type: "mouseReleased", x, y, button, buttons: 0, clickCount: n, modifiers });
      }
    });
  }

  async mouseMove(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as PointParams;
    const tabId = await this.tabId(p);
    const drawn = await this.drawForInput(tabId);
    const at = await this.point(tabId, p.x, p.y, p.ref, "point", true, p.target);
    await this.pointer(tabId, at.x, at.y, "move");
    await this.throughOverlay(tabId, () => this.mouse(tabId, { type: "mouseMoved", x: at.x, y: at.y }));
    return { tabId, ...at, ...drawn };
  }

  async drag(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as DragParams;
    const steps = p.steps ?? DEFAULT_DRAG_STEPS;
    if (!Number.isInteger(steps) || steps < 1 || steps > MAX_DRAG_STEPS) {
      throw invalid(`steps must be an integer from 1 to ${MAX_DRAG_STEPS}`);
    }
    const tabId = await this.tabId(p);
    const drawn = await this.drawForInput(tabId);
    let from = await this.point(tabId, p.fromX, p.fromY, p.fromRef, "from", true, p.fromTarget);
    const firstFrom = from;
    // The drop target may sit under a drag preview later; don't require it uncovered.
    const to = await this.point(tabId, p.toX, p.toY, p.toRef, "to", true, p.toTarget, false);
    // Scrolling the end into view may have moved the start element.
    if ((p.fromRef !== undefined || p.fromTarget !== undefined) && (p.toRef !== undefined || p.toTarget !== undefined)) {
      from = await this.point(tabId, undefined, undefined, p.fromRef, "from", false, p.fromTarget);
    }
    await this.pointer(tabId, from.x, from.y, "move");
    await this.throughOverlay(tabId, async () => {
      await this.mouse(tabId, { type: "mouseMoved", x: from.x, y: from.y });
      await this.mouse(tabId, { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
      // The pointer travels with the drag; the drop waits for it to arrive.
      const arrived = this.pointer(tabId, to.x, to.y, "drag");
      for (let i = 1; i <= steps; i++) {
        const x = round2(from.x + ((to.x - from.x) * i) / steps);
        const y = round2(from.y + ((to.y - from.y) * i) / steps);
        await this.mouse(tabId, { type: "mouseMoved", x, y, button: "left", buttons: 1 });
      }
      await arrived;
      await this.mouse(tabId, { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
    });
    return { tabId, ...to, ...dragEnds(from, to), ...reResolvedOf(firstFrom, to), ...drawn };
  }

  async scroll(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as ScrollParams;
    const deltaX = p.deltaX === undefined ? 0 : finite(p.deltaX, "deltaX");
    const deltaY = p.deltaY === undefined ? 0 : finite(p.deltaY, "deltaY");
    const intoView = deltaX === 0 && deltaY === 0;
    if (intoView && p.ref === undefined && p.target === undefined) {
      throw invalid("pass a non-zero deltaX or deltaY, or a ref or target to scroll into view");
    }
    const tabId = await this.tabId(p);
    const drawn = await this.drawForInput(tabId);
    // Scrolling into view only needs it visible, not clickable.
    const at = await this.point(tabId, p.x, p.y, p.ref, "point", true, p.target, false);
    if (intoView) return { tabId, ...at, scrolledIntoView: true, ...drawn };
    const { x, y } = at;
    await this.pointer(tabId, x, y, "scroll");
    await this.throughOverlay(tabId, async () => {
      await this.mouse(tabId, { type: "mouseMoved", x, y });
      await this.mouse(tabId, { type: "mouseWheel", x, y, deltaX, deltaY });
    });
    return { tabId, ...at, ...drawn };
  }

  async type(params: unknown): Promise<InputResult> {
    const p = (params ?? {}) as TypeParams;
    if (typeof p.text !== "string" || p.text === "") throw invalid("text must be a non-empty string");
    if (p.text.length > MAX_TEXT_LENGTH) throw invalid(`text is longer than ${MAX_TEXT_LENGTH} characters`);
    const tabId = await this.tabId(p);
    const drawn = await this.drawForInput(tabId);
    let at: Awaited<ReturnType<InputController["point"]>> | undefined;
    if (p.ref !== undefined || p.target !== undefined) {
      // Focus the element the way a user would: click it.
      at = await this.point(tabId, undefined, undefined, p.ref, "point", true, p.target);
      await this.press(tabId, at.x, at.y, "left", 1, 0);
    }
    await this.assertFocusNotSensitive(tabId);
    await this.sessions.emulateFocus(tabId);
    await this.sessions.send(tabId, "Input.insertText", { text: p.text });
    return at ? { tabId, ...at, ...drawn } : { tabId, ...drawn };
  }

  /** Throws sensitive_field when the focused element is a password, card or one-time-code field. */
  private async assertFocusNotSensitive(tabId: number): Promise<void> {
    const { result } = await this.sessions.send<{ result?: { value?: FieldDescriptor | null } }>(
      tabId,
      "Runtime.evaluate",
      { expression: FOCUSED_FIELD_EXPRESSION, returnByValue: true },
    );
    const field = result?.value;
    const reason = field ? sensitiveFieldReason(field) : null;
    if (reason) throw sensitiveFieldError(reason);
  }

  async key(params: unknown): Promise<InputResult> {
    const p = (params ?? {}) as KeyParams;
    if (typeof p.keys !== "string") throw invalid("keys must be a string like \"Enter\" or \"ctrl+a\"");
    let combos;
    try {
      combos = parseKeySequence(p.keys);
    } catch (err) {
      if (err instanceof KeyParseError) throw invalid(err.message);
      throw err;
    }
    const tabId = await this.tabId(p);
    const drawn = await this.drawForInput(tabId);
    const events = combos.map((combo) => comboToKeyEvents(combo));
    // Keys that insert characters are typing too.
    if (events.some((list) => list.some((e) => e.text !== undefined && e.text !== "\r"))) {
      await this.assertFocusNotSensitive(tabId);
    }
    await this.sessions.emulateFocus(tabId);
    for (const list of events) {
      for (const event of list) {
        await this.sessions.send(tabId, "Input.dispatchKeyEvent", event);
      }
    }
    return { tabId, ...drawn };
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

/** Drag results: the re-resolution notes of both ends, if any. */
export function reResolvedOf(...points: Array<{ reResolved?: string }>): { reResolved?: string } {
  const notes = points.map((p) => p.reResolved).filter((n): n is string => !!n);
  return notes.length ? { reResolved: notes.join(" ") } : {};
}

/** Drag results: what the start was, when it was an element (the end's fields are the result's own). */
export function dragEnds(from: { ref?: string; role?: string; name?: string }, _to: unknown): { from?: { ref?: string; role?: string; name?: string } } {
  if (from.ref === undefined && from.role === undefined) return {};
  return { from: { ...(from.ref ? { ref: from.ref } : {}), ...(from.role ? { role: from.role } : {}), ...(from.name !== undefined ? { name: from.name } : {}) } };
}

export interface PointSources {
  ref?: (ref: unknown, options: { scroll?: boolean }) => Promise<{ x: number; y: number; reResolved?: string }>;
  target?: (
    target: unknown,
    options: { scroll?: boolean; pointer?: boolean; what?: string },
  ) => Promise<{ x: number; y: number; ref?: string; role: string; name: string }>;
  xy: (x: unknown, y: unknown) => Promise<{ x: number; y: number }>;
}

/**
 * Shared by both drivers: one of x/y, ref or target, as a CSS point plus
 * what it resolved to. `what` is "point", "from" or "to" (for drag).
 */
export async function resolvePoint(
  p: { x: unknown; y: unknown; ref: unknown; target: unknown; what: string; scroll: boolean; pointer: boolean },
  sources: PointSources,
): Promise<{ x: number; y: number; ref?: string; role?: string; name?: string; reResolved?: string }> {
  const label = p.what === "point" ? "" : `${p.what} `;
  const targetName = p.what === "point" ? "target" : `${p.what}Target`;
  const refName = p.what === "point" ? "ref" : `${p.what}Ref`;
  const given = [p.x !== undefined || p.y !== undefined, p.ref !== undefined, p.target !== undefined].filter(Boolean).length;
  if (given > 1) throw invalid(`pass only one of ${label}x/y, ${refName} or ${targetName}`);
  if (p.target !== undefined) {
    if (!sources.target) throw invalid(`${targetName} is not available here; pass a ${refName} or x/y`);
    return sources.target(p.target, { scroll: p.scroll, pointer: p.pointer, what: targetName });
  }
  if (p.ref !== undefined) {
    if (!sources.ref) throw invalid("element refs are not available here; pass x/y from a screenshot");
    const at = await sources.ref(p.ref, { scroll: p.scroll });
    return { ...at, ref: p.ref as string };
  }
  if (p.x === undefined || p.y === undefined) {
    throw invalid(`pass ${label}x and ${label}y (screenshot pixels), a ${refName} from read_page or find, or a ${targetName}`);
  }
  return sources.xy(p.x, p.y);
}
