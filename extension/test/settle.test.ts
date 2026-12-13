// The settle policy (fake timers), the CDP activity tracker, and how the
// gate uses them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpActivity } from "../src/cdp-activity.js";
import { DialogInterrupt } from "../src/debugger.js";
import {
  SETTLE,
  TabActivity,
  pageQuietExpression,
  settle,
  type ActivityState,
  type DomQuiet,
  type SettleWatch,
} from "../src/settle.js";

/**
 * A page under test: `mutateEvery` keeps the DOM busy, `requests` and
 * `navigating` are flipped by the test; domQuiet follows the real policy of
 * pageQuiet on fake timers.
 */
class FakePage implements SettleWatch {
  s: ActivityState = { navigating: false, navigated: false, networkIdle: false, dialog: false, inFlight: 0 };
  /** The DOM changes until this time (ms since the test start). */
  busyUntil = 0;
  probes = 0;
  private readonly listeners = new Set<() => void>();
  private readonly t0 = Date.now();

  set(patch: Partial<ActivityState>): void {
    this.s = { ...this.s, ...patch };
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
    this.probes++;
    const now = Date.now() - this.t0;
    const quietAt = Math.max(now, this.busyUntil) + quietMs;
    const cap = now + maxMs;
    return new Promise((resolve) => setTimeout(() => resolve(quietAt <= cap ? "quiet" : "busy"), Math.min(quietAt, cap) - now));
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export { FakePage };

/** Run settle and advance fake time until it resolves. */
async function run(page: SettleWatch, kind: "action" | "load" = "action") {
  const p = settle(page, kind);
  let done: Awaited<typeof p> | undefined;
  void p.then((v) => (done = v));
  for (let i = 0; i < 2_000 && !done; i++) await vi.advanceTimersByTimeAsync(10);
  return done!;
}

describe("settle policy", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("returns after the quiet window when nothing happens", async () => {
    const page = new FakePage();
    const settled = await run(page);
    expect(settled.reason).toBe("quiet");
    expect(settled.waitedMs).toBeGreaterThanOrEqual(SETTLE.quietMs);
    expect(settled.waitedMs).toBeLessThan(SETTLE.quietMs + 50);
  });

  it("waits out DOM activity, then the quiet window", async () => {
    const page = new FakePage();
    page.busyUntil = 500;
    const settled = await run(page);
    expect(settled).toMatchObject({ reason: "quiet" });
    expect(settled.waitedMs).toBeGreaterThanOrEqual(700);
    expect(settled.waitedMs).toBeLessThan(760);
  });

  it("stops at the action cap when the DOM never goes quiet (a spinner)", async () => {
    const page = new FakePage();
    page.busyUntil = 60_000;
    const settled = await run(page);
    expect(settled).toEqual({ reason: "cap", waitedMs: SETTLE.actionCapMs });
  });

  it("holds while requests are in flight, then looks at the DOM again", async () => {
    const page = new FakePage();
    page.set({ inFlight: 1 });
    setTimeout(() => {
      page.busyUntil = 650; // the response renders results
      page.set({ inFlight: 0 });
    }, 600);
    const settled = await run(page);
    expect(settled.reason).toBe("quiet");
    expect(settled.waitedMs).toBeGreaterThanOrEqual(850);
    expect(settled.waitedMs).toBeLessThan(920);
    expect(page.probes).toBe(2);
  });

  it("stops at the cap when a request never finishes", async () => {
    const page = new FakePage();
    page.set({ inFlight: 1 });
    expect(await run(page)).toEqual({ reason: "cap", waitedMs: SETTLE.actionCapMs });
  });

  it("ends at once when a dialog opens", async () => {
    const page = new FakePage();
    page.busyUntil = 60_000;
    setTimeout(() => page.set({ dialog: true }), 300);
    expect(await run(page)).toEqual({ reason: "dialog", waitedMs: 300 });
  });

  it("waits for a navigation the action started, past the action cap", async () => {
    const page = new FakePage();
    setTimeout(() => page.set({ navigating: true, navigated: true }), 50);
    setTimeout(() => {
      page.busyUntil = 2_600;
      page.set({ navigating: false });
    }, 2_500);
    const settled = await run(page);
    expect(settled.reason).toBe("navigation");
    expect(settled.waitedMs).toBeGreaterThanOrEqual(2_800);
    expect(settled.waitedMs).toBeLessThan(2_900);
  });

  it("ends a navigation at networkIdle", async () => {
    const page = new FakePage();
    page.busyUntil = 60_000;
    page.set({ navigating: true, navigated: true });
    setTimeout(() => page.set({ navigating: false }), 1_000);
    setTimeout(() => page.set({ networkIdle: true }), 1_700);
    expect(await run(page)).toEqual({ reason: "navigation", waitedMs: 1_700 });
  });

  it("caps a navigation that never finishes loading", async () => {
    const page = new FakePage();
    page.set({ navigating: true, navigated: true });
    expect(await run(page)).toEqual({ reason: "navigation", waitedMs: SETTLE.navigationCapMs });
  });

  it("after navigate's own load, only the action cap applies", async () => {
    const page = new FakePage();
    page.busyUntil = 60_000;
    expect(await run(page, "load")).toEqual({ reason: "cap", waitedMs: SETTLE.actionCapMs });
  });

  it("retries when the document goes away under the probe", async () => {
    const page = new FakePage();
    let first = true;
    const probe = page.domQuiet.bind(page);
    page.domQuiet = (q, m) => {
      if (first) {
        first = false;
        return Promise.resolve("gone");
      }
      return probe(q, m);
    };
    const settled = await run(page);
    expect(settled.reason).toBe("quiet");
    expect(settled.waitedMs).toBeGreaterThanOrEqual(SETTLE.retryMs + SETTLE.quietMs);
  });
});

describe("settle where scripts can't run", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("gives up on the DOM after a few failed probes instead of waiting for the cap", async () => {
    const page = new FakePage();
    page.domQuiet = () => (page.probes++, Promise.resolve("gone"));
    const settled = await run(page);
    expect(settled.reason).toBe("quiet");
    expect(page.probes).toBe(SETTLE.goneRetries + 1);
    expect(settled.waitedMs).toBeLessThan(SETTLE.retryMs * (SETTLE.goneRetries + 1) + 20);
  });
});

describe("CdpActivity", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    let dialogOpen = false;
    const evaluated: string[] = [];
    let answer: () => Promise<unknown> = async () => "quiet";
    const activity = new CdpActivity({
      evaluate: (_tabId, expression) => {
        evaluated.push(expression);
        return answer();
      },
      dialogOpen: () => dialogOpen,
    });
    activity.setMainFrame(1, "main", "L1");
    return {
      activity,
      evaluated,
      setDialog: (open: boolean) => (dialogOpen = open),
      answer: (fn: () => Promise<unknown>) => (answer = fn),
    };
  }

  it("counts requests in flight, but not streams, sockets or long polls", () => {
    const { activity } = setup();
    const w = activity.watch(1);
    activity.event(1, "Network.requestWillBeSent", { requestId: "a", type: "Fetch", loaderId: "L1" });
    activity.event(1, "Network.requestWillBeSent", { requestId: "s", type: "EventSource", loaderId: "L1" });
    activity.event(1, "Network.requestWillBeSent", { requestId: "w", type: "WebSocket", loaderId: "L1" });
    expect(w.state().inFlight).toBe(1);
    vi.advanceTimersByTime(SETTLE.longRequestMs);
    expect(w.state().inFlight).toBe(0); // open 2 s: a long poll
    activity.event(1, "Network.requestWillBeSent", { requestId: "b", type: "XHR", loaderId: "L1" });
    expect(w.state().inFlight).toBe(1);
    activity.event(1, "Network.loadingFinished", { requestId: "b" });
    expect(w.state().inFlight).toBe(0);
  });

  it("wakes a waiter when a request ages into a long poll", async () => {
    const { activity } = setup();
    const w = activity.watch(1);
    activity.event(1, "Network.requestWillBeSent", { requestId: "a", type: "Fetch" });
    let woke = 0;
    w.onChange(() => woke++);
    w.state();
    await vi.advanceTimersByTimeAsync(SETTLE.longRequestMs + 5);
    expect(woke).toBe(1);
    expect(w.state().inFlight).toBe(0);
  });

  it("tracks main-frame navigation and networkIdle for the current loader only", () => {
    const { activity } = setup();
    const w = activity.watch(1);
    activity.event(1, "Page.frameStartedLoading", { frameId: "child" });
    expect(w.state()).toMatchObject({ navigating: false, navigated: false });
    activity.event(1, "Page.frameStartedLoading", { frameId: "main" });
    expect(w.state()).toMatchObject({ navigating: true, navigated: true });
    activity.event(1, "Page.lifecycleEvent", { frameId: "main", loaderId: "L2", name: "init" });
    activity.event(1, "Page.lifecycleEvent", { frameId: "main", loaderId: "L1", name: "networkIdle" });
    expect(w.state().networkIdle).toBe(false); // the old document's
    activity.event(1, "Page.frameNavigated", { frame: { id: "main", loaderId: "L2" } });
    activity.event(1, "Page.frameStoppedLoading", { frameId: "main" });
    activity.event(1, "Page.lifecycleEvent", { frameId: "main", loaderId: "L2", name: "networkIdle" });
    expect(w.state()).toMatchObject({ navigating: false, navigated: true, networkIdle: true });
    // A watch that started after the navigation doesn't count it.
    expect(activity.watch(1).state()).toMatchObject({ navigated: false, networkIdle: false });
  });

  it("drops the old document's requests when the main frame navigates", () => {
    const { activity } = setup();
    const w = activity.watch(1);
    activity.event(1, "Network.requestWillBeSent", { requestId: "old", type: "Fetch", loaderId: "L1" });
    activity.event(1, "Network.requestWillBeSent", { requestId: "L2", type: "Document", loaderId: "L2", frameId: "main" });
    expect(w.state()).toMatchObject({ inFlight: 2, navigated: true });
    activity.event(1, "Page.frameNavigated", { frame: { id: "main", loaderId: "L2" } });
    expect(w.state().inFlight).toBe(1);
  });

  it("reports dialogs, and probes the DOM with a Runtime.evaluate of pageQuiet", async () => {
    const t = setup();
    const w = t.activity.watch(1);
    expect(await w.domQuiet(200, 1500)).toBe("quiet");
    expect(t.evaluated).toEqual([pageQuietExpression(200, 1500)]);
    t.answer(async () => {
      throw new DialogInterrupt({ tabId: 1, type: "alert", message: "", url: "" });
    });
    expect(await w.domQuiet(200, 1500)).toBe("dialog");
    t.answer(async () => {
      throw new Error("Execution context was destroyed.");
    });
    expect(await w.domQuiet(200, 1500)).toBe("gone");
    t.activity.event(1, "Page.javascriptDialogOpening", { type: "alert" });
    expect(w.state().dialog).toBe(true);
    const later = t.activity.watch(1);
    expect(later.state().dialog).toBe(false);
    t.setDialog(true);
    expect(later.state().dialog).toBe(true);
  });
});

describe("TabActivity (Firefox, and Chrome tabs without a session)", () => {
  it("follows tabs.onUpdated and runs the page probe", async () => {
    const probes: Array<[number, number, number]> = [];
    const activity = new TabActivity(async (tabId, q, m) => {
      probes.push([tabId, q, m]);
      return "quiet";
    });
    const w = activity.watch(3);
    activity.updated(3, { status: "loading" });
    expect(w.state()).toMatchObject({ navigating: true, navigated: true });
    activity.updated(3, { status: "complete" });
    expect(w.state()).toMatchObject({ navigating: false, navigated: true });
    activity.dialog(3);
    expect(w.state().dialog).toBe(true);
    expect(await w.domQuiet(200, 900)).toBe("quiet");
    expect(probes).toEqual([[3, 200, 900]]);
    w.dispose();
  });
});

describe("pageQuiet in a page", () => {
  it("is a self-contained expression", () => {
    const expr = pageQuietExpression(200, 1500);
    expect(expr).toMatch(/^\(function pageQuiet\(quietMs, maxMs, dialogEvent\)/);
    expect(expr.endsWith("(200, 1500)")).toBe(true);
    expect(() => new Function(`return ${expr}`)).not.toThrow();
  });
});
