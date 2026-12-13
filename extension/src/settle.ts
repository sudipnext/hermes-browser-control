// Settling after an action: wait until the page has reacted, so the agent
// doesn't have to sleep before it looks. The policy is the same in every
// browser; what feeds it differs:
//   Chrome (CdpActivity): main-frame navigation and lifecycle events, and the
//     requests in flight, from the DevTools protocol; DOM quiet from a
//     MutationObserver the page runs for one Runtime.evaluate.
//   Firefox, and Chrome tabs without a debugger session (TabActivity):
//     navigation from tabs.onUpdated; DOM quiet from the same page function
//     run with scripting.executeScript, which also counts finished resource
//     loads (PerformanceObserver) as activity. Requests still in flight are
//     invisible there.
//
// Policy: return once the DOM was quiet for SETTLE.quietMs and no relevant
// request is in flight, at most SETTLE.actionCapMs after the action. If a
// navigation started, wait for it to load (networkIdle ends it at once) and
// for the new page to go quiet, at most SETTLE.navigationCapMs. A JavaScript
// dialog ends the wait immediately.
import type { Settled, SettleReason } from "@hermes-browser-control/shared";

/** Every settle tunable, in one place. */
export const SETTLE = {
  /** The DOM must have been quiet this long. */
  quietMs: 200,
  /** Most an in-page action waits. */
  actionCapMs: 1_500,
  /** Most an action waits once it started a navigation (counted from the action). */
  navigationCapMs: 8_000,
  /** A request open longer than this is a long poll or a stream: it doesn't hold the wait. */
  longRequestMs: 2_000,
  /** After the page went away under the DOM probe without a navigation event, look again this soon. */
  retryMs: 50,
  /** Give up watching the DOM after this many probes in a row fail (a page scripts can't run in). */
  goneRetries: 3,
} as const;

export type SettleTunables = { -readonly [K in keyof typeof SETTLE]: number };

/** What the DOM probe saw: quiet for the window, still busy at its deadline, a dialog, or the page went away. */
export type DomQuiet = "quiet" | "busy" | "dialog" | "gone";

/** What a settle source knows about the tab right now. */
export interface ActivityState {
  /** A main-frame navigation is under way (started, not yet loaded or stopped). */
  navigating: boolean;
  /** A main-frame navigation started since the watch began. */
  navigated: boolean;
  /** The current document reached networkIdle (Chrome lifecycle event) after a navigation in this watch. */
  networkIdle: boolean;
  /** A JavaScript dialog is open, or opened since the watch began. */
  dialog: boolean;
  /** Requests in flight that should hold the wait (not streams or long polls). */
  inFlight: number;
}

/** One action's view of a tab: what happens from just before the action on. */
export interface SettleWatch {
  /** state().inFlight counts real requests (Chrome over CDP); otherwise it is always 0. */
  readonly seesRequests?: boolean;
  state(): ActivityState;
  /** Calls back on every change of state(); returns the unsubscribe. */
  onChange(listener: () => void): () => void;
  /** Watch the DOM for at most maxMs: resolves once it was quiet for quietMs. */
  domQuiet(quietMs: number, maxMs: number): Promise<DomQuiet>;
  /** Stop listening. */
  dispose(): void;
}

/**
 * Wait for the page to settle. "action" waits up to the action cap, or the
 * navigation cap once a navigation starts. "load" is for navigate and
 * tab_create, whose page already loaded: the rest (hydration, first fetches)
 * gets the action cap.
 */
export async function settle(
  watch: SettleWatch,
  kind: "action" | "load" = "action",
  tunables: SettleTunables = SETTLE,
): Promise<Settled> {
  const start = Date.now();
  let deadline = start + tunables.actionCapMs;
  let sawNavigation = false;
  const done = (reason: SettleReason): Settled => ({ waitedMs: Date.now() - start, reason });
  const timeLeft = () => deadline - Date.now();

  /** Resolves when state changes in a way `stop` cares about, or after ms. */
  const until = (stop: (s: ActivityState) => boolean, ms: number): Promise<void> =>
    new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let off = () => {};
      const finish = () => {
        clearTimeout(timer);
        off();
        resolve();
      };
      off = watch.onChange(() => {
        if (stop(watch.state())) finish();
      });
      timer = setTimeout(finish, Math.max(0, ms));
      if (stop(watch.state())) finish();
    });

  let gone = 0;
  const interrupts = (s: ActivityState) => s.dialog || s.navigating || (sawNavigation && s.networkIdle);

  for (;;) {
    const s = watch.state();
    if (s.dialog) return done("dialog");
    if (s.navigated && kind === "action" && !sawNavigation) {
      sawNavigation = true;
      deadline = start + Math.max(tunables.navigationCapMs, tunables.actionCapMs);
    }
    if (sawNavigation && s.networkIdle && !s.navigating) return done("navigation");
    if (timeLeft() <= 0) return done(sawNavigation ? "navigation" : "cap");
    if (s.navigating) {
      await until((n) => n.dialog || !n.navigating || n.networkIdle, timeLeft());
      continue;
    }
    // Watch the DOM, but stop early when a navigation or dialog shows up.
    let interrupted = false;
    const probe = watch.domQuiet(tunables.quietMs, timeLeft()).catch((): DomQuiet => "gone");
    const result = await Promise.race([
      probe,
      until(interrupts, timeLeft()).then(() => {
        interrupted = true;
        return "interrupted" as const;
      }),
    ]);
    if (interrupted || result === "interrupted") continue;
    if (result === "dialog") return done("dialog");
    if (result === "gone") {
      // Nothing to watch the DOM in (scripts can't run there): settle on navigation and requests alone.
      if (++gone > tunables.goneRetries) {
        if (watch.state().inFlight === 0 && !watch.state().navigating) return done(sawNavigation ? "navigation" : "quiet");
        await until((n) => n.inFlight === 0 || n.dialog || n.navigating, timeLeft());
        continue;
      }
      // The document went away (a navigation the events haven't shown yet).
      await until((n) => n.dialog || n.navigating || n.navigated !== s.navigated, tunables.retryMs);
      continue;
    }
    gone = 0;
    if (result === "busy") continue; // ran out of time: the loop returns cap
    const now = watch.state();
    if (now.dialog) return done("dialog");
    if (now.navigating) continue;
    if (now.inFlight === 0) return done(sawNavigation ? "navigation" : "quiet");
    // Quiet DOM, but requests still out: wait for them, then look at the DOM again.
    await until((n) => n.inFlight === 0 || n.dialog || n.navigating, timeLeft());
  }
}

/** Settle without a watch: nothing to wait for. */
export const NOT_SETTLED: Settled = { waitedMs: 0, reason: "quiet" };

/**
 * Runs in the page (stringified for Runtime.evaluate, or as a
 * scripting.executeScript func): resolves "quiet" once no DOM mutation and no
 * finished resource load happened for quietMs, "busy" at maxMs, "dialog" when
 * the Firefox dialog patch reports one (dialogEvent). Self-contained.
 */
export function pageQuiet(quietMs: number, maxMs: number, dialogEvent?: string): Promise<string> {
  return new Promise((resolve) => {
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | undefined;
    let perf: PerformanceObserver | undefined;
    const onDialog = () => finish("dialog");
    const finish = (outcome: string) => {
      clearTimeout(quietTimer);
      clearTimeout(capTimer);
      observer?.disconnect();
      perf?.disconnect();
      if (dialogEvent) window.removeEventListener(dialogEvent, onDialog);
      resolve(outcome);
    };
    const activity = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish("quiet"), quietMs);
    };
    try {
      observer = new MutationObserver(activity);
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {
      // No document to watch (about:blank in flux): time alone decides.
    }
    try {
      perf = new PerformanceObserver(activity);
      perf.observe({ type: "resource" });
    } catch {
      // Not supported here.
    }
    if (dialogEvent) window.addEventListener(dialogEvent, onDialog);
    capTimer = setTimeout(() => finish("busy"), Math.max(0, maxMs));
    activity();
  });
}

/** The page function as a Runtime.evaluate expression. */
export function pageQuietExpression(quietMs: number, maxMs: number): string {
  return `(${pageQuiet.toString()})(${Math.round(quietMs)}, ${Math.round(maxMs)})`;
}

const NAV_RESET: Pick<ActivityState, "navigated" | "networkIdle" | "dialog"> = {
  navigated: false,
  networkIdle: false,
  dialog: false,
};

/**
 * Settle source over chrome.tabs / browser.tabs: navigation from
 * tabs.onUpdated, the DOM from pageQuiet run by the caller (scripting).
 * Used by Firefox, and by Chrome for tabs without a debugger session.
 */
export class TabActivity {
  private readonly loading = new Set<number>();
  private readonly watches = new Map<number, Set<TabWatch>>();

  constructor(
    private readonly runQuiet: (tabId: number, quietMs: number, maxMs: number) => Promise<DomQuiet>,
  ) {}

  /** Feed tabs.onUpdated here. */
  updated(tabId: number, change: { status?: string }): void {
    if (change.status === "loading") this.loading.add(tabId);
    else if (change.status === "complete") this.loading.delete(tabId);
    else return;
    for (const w of this.watches.get(tabId) ?? []) w.update(change.status === "loading");
  }

  /** The tab closed. */
  forget(tabId: number): void {
    this.loading.delete(tabId);
    for (const w of this.watches.get(tabId) ?? []) w.update(false);
  }

  /** A dialog was reported in the tab (Firefox answers them at once). */
  dialog(tabId: number): void {
    for (const w of this.watches.get(tabId) ?? []) w.dialogSeen();
  }

  watch(tabId: number): SettleWatch {
    let set = this.watches.get(tabId);
    if (!set) this.watches.set(tabId, (set = new Set()));
    const w = new TabWatch(this.loading.has(tabId), (q, m) => this.runQuiet(tabId, q, m), () => {
      set.delete(w);
      if (set.size === 0 && this.watches.get(tabId) === set) this.watches.delete(tabId);
    });
    set.add(w);
    return w;
  }
}

class TabWatch implements SettleWatch {
  private s: ActivityState;
  private readonly listeners = new Set<() => void>();

  constructor(
    loading: boolean,
    private readonly quiet: (quietMs: number, maxMs: number) => Promise<DomQuiet>,
    private readonly onDispose: () => void,
  ) {
    this.s = { ...NAV_RESET, navigating: loading, inFlight: 0 };
  }

  update(loading: boolean): void {
    this.s = { ...this.s, navigating: loading, navigated: this.s.navigated || loading };
    this.changed();
  }

  dialogSeen(): void {
    this.s = { ...this.s, dialog: true };
    this.changed();
  }

  private changed(): void {
    for (const l of [...this.listeners]) l();
  }

  state(): ActivityState {
    return this.s;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  domQuiet(quietMs: number, maxMs: number): Promise<DomQuiet> {
    return this.quiet(quietMs, maxMs);
  }

  dispose(): void {
    this.listeners.clear();
    this.onDispose();
  }
}

/** Map a page probe's answer (or its failure) to DomQuiet. */
export function asDomQuiet(value: unknown): DomQuiet {
  return value === "quiet" || value === "busy" || value === "dialog" ? value : "gone";
}

/** Render a Settled compactly for logs and text output: "quiet after 212 ms". */
export function describeSettled(s: Settled): string {
  return `${s.reason} after ${s.waitedMs} ms`;
}
