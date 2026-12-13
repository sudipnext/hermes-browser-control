import { describe, expect, it, vi } from "vitest";
import { BATCH_MAX_STEPS, ErrorCodes, MethodError, Methods, type DialogInfo } from "@hermes-browser-control/shared";
import { parseBatch, runBatch, withoutHash, type BatchDeps } from "../src/batch.js";
import { AgentControl } from "../src/control.js";
import type { EffectsSession } from "../src/effects.js";
import type { Handler } from "../src/handlers.js";

interface FakeTab {
  id: number;
  url: string;
}

/** A browser with Hermes tabs 1 and 2; handlers record their calls and can change a tab's URL. */
function setup(options: { blocked?: string[]; denied?: string[] } = {}) {
  const tabs = new Map<number, FakeTab>([
    [1, { id: 1, url: "https://shop.test/form" }],
    [2, { id: 2, url: "https://other.test/" }],
  ]);
  let active = 1;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const order: string[] = [];
  const behaviour = new Map<string, (params: Record<string, unknown>) => unknown>();
  const handlers = new Map<string, Handler>();
  for (const method of Object.values(Methods)) {
    handlers.set(method, async (params) => {
      const p = params as Record<string, unknown>;
      calls.push({ method, params: p });
      order.push(`run ${method}`);
      const custom = behaviour.get(method);
      if (custom) return custom(p);
      if (method === Methods.Navigate && typeof p.url === "string") tabs.get(p.tabId as number)!.url = p.url;
      if (method === Methods.TabSelect) active = p.tabId as number;
      return { tabId: p.tabId, ref: "e1", role: "button", name: "Go" };
    });
  }
  const assertAllowed = vi.fn(async (url: string, what = "the page") => {
    order.push(`blocklist ${url}`);
    if (options.blocked?.some((b) => url.includes(b))) throw new MethodError(ErrorCodes.SiteBlocked, `${what} ${url} is refused`);
  });
  const requireApproval = vi.fn(async (tabId: number, url: string, action: string) => {
    order.push(`approve ${tabId} ${new URL(url).origin} ${action}`);
    if (options.denied?.some((d) => url.includes(d))) throw new MethodError(ErrorCodes.SiteDenied, `the user denied ${url}`);
  });
  const finished: unknown[] = [];
  const effects = vi.fn(async (tabId: number): Promise<EffectsSession> => {
    order.push(`effects start ${tabId}`);
    return {
      finish: async (input) => {
        finished.push(input);
        return { noChange: true };
      },
      dispose: () => {},
    };
  });
  const deps: BatchDeps = {
    handlers,
    guard: { assertAllowed, requireApproval },
    tabs: {
      resolveTab: async (tabId: unknown) => {
        const id = tabId === undefined ? active : (tabId as number);
        const tab = tabs.get(id);
        if (!tab) throw new MethodError(ErrorCodes.TabNotAllowed, `tab ${id} is not in the "Hermes" tab group`);
        return { ...tab };
      },
    },
    effects,
  };
  return { tabs, calls, order, behaviour, deps, assertAllowed, requireApproval, effects, finished };
}

const step = (tool: string, method: string, params: Record<string, unknown> = {}) => ({ tool, method, params });
const click = (params: Record<string, unknown> = { ref: "e1" }) => step("click", Methods.Click, params);
const typeStep = (text: string) => step("type", Methods.Type, { text });

describe("batch validation", () => {
  it("rejects malformed batches before anything runs", () => {
    expect(() => parseBatch({ steps: [] })).toThrow(/non-empty/);
    const many = Array.from({ length: BATCH_MAX_STEPS + 1 }, () => click());
    expect(() => parseBatch({ steps: many })).toThrow(new RegExp(`at most ${BATCH_MAX_STEPS} steps`));
    expect(() => parseBatch({ steps: [step("js", Methods.Evaluate, { code: "1" })] })).toThrow(/step 1 \(js\): a batch step can't call/);
    expect(() => parseBatch({ steps: [click(), step("tab_select", Methods.TabSelect)] })).toThrow(/step 2 \(tab_select\): tab_select needs a tabId/);
    expect(() => parseBatch({ steps: [click({ tabId: "one" })] })).toThrow(/tabId must be an integer/);
  });

  it("runs nothing when a step's tab is outside the Hermes group", async () => {
    const t = setup();
    const err = await runBatch({ steps: [click(), typeStep("hi"), click({ ref: "e2", tabId: 9 })] }, t.deps).catch((e) => e);
    expect(err).toBeInstanceOf(MethodError);
    expect(err.code).toBe(ErrorCodes.TabNotAllowed);
    expect(err.message).toBe('step 3 (click): tab 9 is not in the "Hermes" tab group');
    expect(err.effect).toBe("none");
    expect(t.calls).toEqual([]);
  });

  it("runs nothing when a step would act on, or open, a blocked site", async () => {
    const t = setup({ blocked: ["bank.test"] });
    const err = await runBatch({ steps: [click(), step("navigate", Methods.Navigate, { url: "bank.test/login" })] }, t.deps).catch((e) => e);
    expect(err.code).toBe(ErrorCodes.SiteBlocked);
    expect(err.message).toMatch(/^step 2 \(navigate\): opening https:\/\/bank\.test\/login is refused/);
    expect(t.calls).toEqual([]);
    expect(t.requireApproval).not.toHaveBeenCalled();

    t.tabs.get(1)!.url = "https://bank.test/home";
    const onPage = await runBatch({ steps: [step("wait_for", Methods.WaitFor, { text: "Hi" })] }, t.deps).catch((e) => e);
    expect(onPage.code).toBe(ErrorCodes.SiteBlocked);
    expect(t.calls).toEqual([]);
  });

  it("asks for site approval once per tab and site, before the first step runs", async () => {
    const t = setup();
    const result = await runBatch(
      {
        steps: [
          step("form_input", Methods.FormInput, { ref: "e3", value: "a" }),
          typeStep("b"),
          click(),
          step("navigate", Methods.Navigate, { url: "https://next.test/page" }),
          click(),
          step("tab_select", Methods.TabSelect, { tabId: 2 }),
          step("key", Methods.Key, { keys: "Enter" }),
        ],
        stopOnNavigation: false,
      },
      t.deps,
    );
    expect(result.ran).toBe(7);
    const approvals = t.order.filter((o) => o.startsWith("approve"));
    expect(approvals).toEqual([
      "approve 1 https://shop.test run 3 steps (fill in a form, type, click)",
      // The page navigate opens is approved up front too.
      "approve 1 https://next.test click",
      // After tab_select, steps without tabId act on the selected tab.
      "approve 2 https://other.test press keys",
    ]);
    expect(t.order.indexOf("run page.formInput")).toBeGreaterThan(t.order.lastIndexOf(approvals.at(-1)!));
    expect(t.calls.at(-1)).toMatchObject({ method: Methods.Key, params: { tabId: 2 } });
  });

  it("runs nothing when the user denies a site", async () => {
    const t = setup({ denied: ["shop.test"] });
    const err = await runBatch({ steps: [step("wait_for", Methods.WaitFor, { text: "x" }), click()] }, t.deps).catch((e) => e);
    expect(err.code).toBe(ErrorCodes.SiteDenied);
    expect(err.message).toMatch(/^step 2 \(click\): the user denied/);
    expect(t.calls).toEqual([]);
  });

  it("runs nothing when a step's method isn't supported in this browser", async () => {
    const t = setup();
    t.deps.unsupported = new Map([[Methods.MouseMove, new MethodError(ErrorCodes.InvalidParams, "hover is not supported")]]);
    const err = await runBatch({ steps: [click(), step("mouse_move", Methods.MouseMove, { ref: "e1" })] }, t.deps).catch((e) => e);
    expect(err.message).toBe("step 2 (mouse_move): hover is not supported");
    expect(t.calls).toEqual([]);
  });
});

describe("batch execution", () => {
  it("runs every step in order on the batch's tab with report none, and reports effects once", async () => {
    const t = setup();
    const result = await runBatch(
      { tabId: 1, steps: [step("form_input", Methods.FormInput, { ref: "e3", value: "Ann" }), typeStep("x"), click()] },
      t.deps,
    );
    expect(result).toMatchObject({ tabId: 1, ran: 3, total: 3, effects: { noChange: true } });
    expect(result.stopped).toBeUndefined();
    expect(result.steps.map((s) => s.status)).toEqual(["ok", "ok", "ok"]);
    expect(t.calls.map((c) => c.params)).toEqual([
      { ref: "e3", value: "Ann", tabId: 1, report: "none" },
      { text: "x", tabId: 1, report: "none" },
      { ref: "e1", tabId: 1, report: "none" },
    ]);
    expect(t.effects).toHaveBeenCalledOnce();
    expect(t.finished).toHaveLength(1);
    expect(t.order.indexOf("effects start 1")).toBeLessThan(t.order.indexOf("run page.formInput"));
  });

  it("skips the effects report with report none", async () => {
    const t = setup();
    const result = await runBatch({ steps: [click()], report: "none" }, t.deps);
    expect(t.effects).not.toHaveBeenCalled();
    expect(result.effects).toBeUndefined();
  });

  it("stops at the first error and skips the rest", async () => {
    const t = setup();
    t.behaviour.set(Methods.Type, () => {
      throw new MethodError(ErrorCodes.StaleRef, "element e4 is no longer in the page", undefined, { next: "Call find." });
    });
    const result = await runBatch({ steps: [click(), typeStep("x"), click(), click()] }, t.deps);
    expect(result.ran).toBe(2);
    expect(result.stopped).toEqual({ step: 2, reason: "error" });
    expect(result.steps.map((s) => s.status)).toEqual(["ok", "error", "skipped", "skipped"]);
    expect(result.steps[1]!.error).toEqual({ code: ErrorCodes.StaleRef, message: "element e4 is no longer in the page", next: "Call find." });
    expect(t.calls).toHaveLength(2);
    expect(t.finished).toEqual([{ result: {} }]);
  });

  it("stops at a dialog that blocks the page (Chrome) without probing the page", async () => {
    const t = setup();
    const dialog: DialogInfo = { tabId: 1, type: "confirm", message: "Delete?", url: "https://shop.test/form" };
    t.behaviour.set(Methods.Click, () => ({ tabId: 1, dialog, note: "a confirm opened" }));
    const result = await runBatch({ steps: [typeStep("x"), click(), typeStep("y")] }, t.deps);
    expect(result.stopped).toEqual({ step: 2, reason: "dialog", dialog });
    expect(result.steps[1]).toMatchObject({ status: "ok", dialog });
    expect(result.steps[2]!.status).toBe("skipped");
    expect(t.finished).toEqual([{ dialog }]);
  });

  it("stops at a dialog Firefox answered, still probing the page (it isn't blocked)", async () => {
    const t = setup();
    const dialog: DialogInfo = { tabId: 1, type: "confirm", message: "Sure?", url: "https://shop.test/form", answered: "dismissed" };
    t.behaviour.set(Methods.Click, () => ({ tabId: 1, dialog }));
    const result = await runBatch({ steps: [click(), typeStep("y")] }, t.deps);
    expect(result.stopped).toEqual({ step: 1, reason: "dialog", dialog });
    expect(t.finished).toEqual([{ result: {} }]);
  });

  it("stops at a dialog seen through currentDialog after a step that doesn't report dialogs", async () => {
    const t = setup();
    let current: DialogInfo | undefined;
    t.deps.currentDialog = () => current;
    const dialog: DialogInfo = { tabId: 1, type: "alert", message: "Saved", url: "https://shop.test/form", answered: "dismissed" };
    t.behaviour.set(Methods.Key, () => {
      current = dialog;
      return { tabId: 1 };
    });
    const result = await runBatch({ steps: [step("key", Methods.Key, { keys: "Enter" }), click()] }, t.deps);
    expect(result.stopped).toMatchObject({ step: 1, reason: "dialog", dialog });
    expect(t.calls).toHaveLength(1);
    // Firefox didn't block: the page is probed as usual.
    expect(t.finished).toEqual([{ result: {} }]);
  });

  it("stops when a step other than navigate changes the URL, unless told not to", async () => {
    const t = setup();
    t.behaviour.set(Methods.Click, (p) => {
      t.tabs.get(p.tabId as number)!.url = "https://shop.test/thanks";
      return { tabId: p.tabId };
    });
    const stopped = await runBatch({ steps: [click(), typeStep("x")] }, t.deps);
    expect(stopped.stopped).toEqual({ step: 1, reason: "navigation", from: "https://shop.test/form", to: "https://shop.test/thanks" });
    expect(stopped.steps.map((s) => s.status)).toEqual(["ok", "skipped"]);

    t.tabs.get(1)!.url = "https://shop.test/form";
    const kept = await runBatch({ steps: [click(), typeStep("x")], stopOnNavigation: false }, t.deps);
    expect(kept.stopped).toBeUndefined();
    expect(kept.ran).toBe(2);
  });

  it("doesn't stop for navigate steps, a fragment change, or a navigation by the last step", async () => {
    const t = setup();
    const navigated = await runBatch(
      { steps: [step("navigate", Methods.Navigate, { url: "https://shop.test/two" }), typeStep("x")] },
      t.deps,
    );
    expect(navigated.stopped).toBeUndefined();

    t.behaviour.set(Methods.Click, (p) => {
      const tab = t.tabs.get(p.tabId as number)!;
      tab.url = tab.url.includes("#") ? "https://shop.test/after" : `${tab.url}#section`;
      return { tabId: p.tabId };
    });
    const hash = await runBatch({ steps: [click(), click()] }, t.deps);
    expect(hash.stopped).toBeUndefined();
    expect(hash.ran).toBe(2);
    expect(withoutHash("https://a.test/x#y")).toBe("https://a.test/x");
  });

  it("stops between steps when the user pressed Stop, and waits out a pause", async () => {
    const t = setup();
    const control = new AgentControl({ maxPauseWaitMs: 1_000 });
    const since = control.stopCount;
    t.deps.checkpoint = () => control.checkpoint(since);
    t.behaviour.set(Methods.Type, () => {
      void control.stop();
      return { tabId: 1 };
    });
    const result = await runBatch({ steps: [typeStep("x"), click()] }, t.deps);
    expect(result.ran).toBe(1);
    expect(result.stopped).toEqual({ step: 2, reason: "error" });
    expect(result.steps[1]).toMatchObject({ status: "error", error: { code: ErrorCodes.StoppedByUser, effect: "none" } });
    expect(t.calls).toHaveLength(1);

    const t2 = setup();
    const since2 = control.stopCount;
    t2.deps.checkpoint = () => control.checkpoint(since2);
    t2.behaviour.set(Methods.Type, () => {
      control.pause();
      setTimeout(() => control.resume(), 20);
      return { tabId: 1 };
    });
    const resumed = await runBatch({ steps: [typeStep("x"), click()] }, t2.deps);
    expect(resumed.ran).toBe(2);
    expect(resumed.stopped).toBeUndefined();
  });
});
