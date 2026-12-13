// Making sure Chrome draws a tab before Hermes looks at it or acts on it.
//
// A window covered by another one (the user is in a terminal, say) gets no
// frames: requestAnimationFrame never fires, Page.captureScreenshot never
// answers, and every click that hits an element waits ~5 s, though the page
// still reports itself visible and focused (focus emulation). Chrome GNOME on
// Xwayland, measured. So before a screenshot or input we check whether the
// tab draws (one rAF in the page), and if it doesn't, bring its window to the
// front and check again.

/** The chrome.tabs / chrome.windows calls the guard needs. */
export interface DrawingApi {
  tabs: {
    get(tabId: number): Promise<{ active?: boolean; windowId?: number }>;
    update(tabId: number, props: { active: boolean }): Promise<unknown>;
  };
  windows: {
    get(windowId: number): Promise<{ state?: string }>;
    update(windowId: number, info: { focused: boolean; state?: "normal" }): Promise<unknown>;
  };
}

/** Whether the tab drew a frame within `ms`: true/false, or null if the page couldn't tell (didn't answer, error). */
export type FrameProbe = (tabId: number, ms: number) => Promise<boolean | null>;

export interface DrawState {
  /**
   * true: the tab drew a frame. false: it didn't, even after its window was
   * brought to the front. null: not checked (a background tab for a
   * screenshot) or the page couldn't tell.
   */
  drawing: boolean | null;
  /** Hermes brought the tab's window to the front (and, for input, made the tab active) to get it drawn. */
  focusedWindow: boolean;
}

export interface EnsureDrawingOptions {
  /**
   * Input: make the tab active in its window too, since an inactive tab
   * never draws. Screenshots leave the active tab alone (a background tab is
   * captured where it is).
   */
  activate: boolean;
}

export interface DrawingGuardOptions {
  /** How long one probe waits for a frame (default 150 ms). */
  probeMs?: number;
  /** How long to keep probing after raising the window (default 1.5 s). */
  focusWaitMs?: number;
  /** How long a positive probe is trusted for, per tab (default 1 s). */
  cacheMs?: number;
  log?: (...args: unknown[]) => void;
}

export const PROBE_MS = 150;
export const FOCUS_WAIT_MS = 1_500;
export const DRAWING_CACHE_MS = 1_000;
/** Extra time a probe's Runtime.evaluate gets to answer beyond its own wait. */
const PROBE_SLACK_MS = 1_000;

/** Runs in the page: resolves true on the next animation frame, false after `ms` without one. */
export function frameProbeExpression(ms: number): string {
  return (
    "new Promise((resolve) => { const t = setTimeout(() => resolve(false), " +
    `${Math.round(ms)}); requestAnimationFrame(() => { clearTimeout(t); resolve(true); }); })`
  );
}

/** A FrameProbe over CDP: one requestAnimationFrame in the page via Runtime.evaluate. */
export function cdpFrameProbe(sessions: {
  send<T = unknown>(tabId: number, method: string, params?: object): Promise<T>;
}): FrameProbe {
  return async (tabId, ms) => {
    const evaluated = sessions.send<{ result?: { value?: unknown } }>(tabId, "Runtime.evaluate", {
      expression: frameProbeExpression(ms),
      awaitPromise: true,
      returnByValue: true,
      silent: true,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms + PROBE_SLACK_MS)));
    try {
      const answer = await Promise.race([evaluated.then((e) => e.result?.value), late]);
      return typeof answer === "boolean" ? answer : null;
    } catch {
      // A dialog, a detach, a navigation: the action's own commands report it.
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

export class DrawingGuard {
  /** When each tab last drew a frame we saw (ms since epoch). */
  private readonly drewAt = new Map<number, number>();

  constructor(
    private readonly api: DrawingApi,
    private readonly probe: FrameProbe,
    private readonly options: DrawingGuardOptions = {},
  ) {}

  forget(tabId: number): void {
    this.drewAt.delete(tabId);
  }

  /**
   * Make sure Chrome draws the tab: if a probe sees no frame, bring the
   * window to the front (restoring it if minimized) and probe until a frame
   * arrives or focusWaitMs passes.
   */
  async ensure(tabId: number, { activate }: EnsureDrawingOptions): Promise<DrawState> {
    const cacheMs = this.options.cacheMs ?? DRAWING_CACHE_MS;
    const drew = this.drewAt.get(tabId);
    if (drew !== undefined && Date.now() - drew < cacheMs) return { drawing: true, focusedWindow: false };

    const tab = await this.api.tabs.get(tabId);
    const windowId = tab.windowId;
    const window = windowId === undefined ? undefined : await this.api.windows.get(windowId).catch(() => undefined);
    const minimized = window?.state === "minimized";
    const inactive = tab.active === false;

    if (inactive && !activate) {
      // A screenshot of a background tab: captured where it is, no tab switch
      // (and no probe: an inactive tab never runs rAF). A minimized window
      // draws nothing at all, though, so restore that.
      if (!minimized || windowId === undefined) return { drawing: null, focusedWindow: false };
      const raised = await this.raise(tabId, windowId, true, false);
      return { drawing: null, focusedWindow: raised };
    }

    if (!minimized && !inactive) {
      const drawing = await this.check(tabId);
      if (drawing !== false) return { drawing, focusedWindow: false };
    }
    if (windowId === undefined) return { drawing: false, focusedWindow: false };
    if (!(await this.raise(tabId, windowId, minimized, inactive && activate))) {
      return { drawing: false, focusedWindow: false };
    }
    const deadline = Date.now() + (this.options.focusWaitMs ?? FOCUS_WAIT_MS);
    for (;;) {
      const drawing = await this.check(tabId);
      if (drawing !== false || Date.now() >= deadline) return { drawing, focusedWindow: true };
    }
  }

  private async check(tabId: number): Promise<boolean | null> {
    const drawing = await this.probe(tabId, this.options.probeMs ?? PROBE_MS);
    if (drawing === true) this.drewAt.set(tabId, Date.now());
    return drawing;
  }

  /** Bring the window to the front (restoring it if minimized), first activating the tab if asked; false if Chrome refused. */
  private async raise(tabId: number, windowId: number, minimized: boolean, activate: boolean): Promise<boolean> {
    try {
      if (activate) await this.api.tabs.update(tabId, { active: true });
      await this.api.windows.update(windowId, minimized ? { focused: true, state: "normal" } : { focused: true });
      this.options.log?.(`tab ${tabId} wasn't drawing: brought window ${windowId} to the front`);
      return true;
    } catch (err) {
      this.options.log?.(`couldn't bring window ${windowId} to the front`, err);
      return false;
    }
  }
}
