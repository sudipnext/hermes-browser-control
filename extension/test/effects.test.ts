// Effects reports: the probe diff, the session (fake env), caps, and the gate.
import { describe, expect, it } from "vitest";
import { EFFECTS_BRIEF_LINES, Methods, type DialogInfo } from "@hermes-browser-control/shared";
import { beginEffects, diffProbes, elementAt, elementChanges, reportMode, type EffectsEnv } from "../src/effects.js";
import type { ProbeElement, ProbeResult } from "../src/effects-probe.js";

const el = (id: number, role: string, name: string, extra: Partial<ProbeElement> = {}): ProbeElement => ({
  id,
  role,
  name,
  box: [0, id * 30, 100, 20],
  ...extra,
});

const probe = (els: ProbeElement[], extra: Partial<ProbeResult> = {}): ProbeResult => ({
  token: "doc1",
  url: "https://shop.test/",
  title: "Shop",
  scroll: [0, 0],
  viewport: [800, 600],
  els,
  visible: els.filter((e) => !e.out).map((e) => e.id),
  ...extra,
});

/** A fake env: probes return the queued results in order. */
function env(probes: ProbeResult[], extra: Partial<EffectsEnv> = {}) {
  const queue = [...probes];
  const created = new Set<(tab: { id?: number; openerTabId?: number }) => void>();
  const removed = new Set<(tabId: number) => void>();
  const calls: string[] = [];
  const e: EffectsEnv = {
    probe: async (_tabId, options) => {
      calls.push(`probe ${JSON.stringify(options)}`);
      const next = queue.shift();
      if (!next) throw new Error("no page");
      return next;
    },
    probeIdOfRef: async (_tabId, ref) => (ref === "e5" ? 5 : undefined),
    refsFor: async (_tabId, ids) => new Map(ids.map((id) => [id, `e${id}`])),
    tabInfo: async (tabId) => (tabId === 1 ? { url: "https://shop.test/", title: "Shop" } : { url: "https://other.test/", title: "", groupId: 7 }),
    isHermesGroup: async (groupId) => groupId === 7,
    onTabCreated: (l) => {
      created.add(l);
      return () => created.delete(l);
    },
    onTabRemoved: (l) => {
      removed.add(l);
      return () => removed.delete(l);
    },
    ...extra,
  };
  return {
    env: e,
    calls,
    open: (id: number, openerTabId = 1) => created.forEach((l) => l({ id, openerTabId })),
    close: (id: number) => removed.forEach((l) => l(id)),
    listeners: () => created.size + removed.size,
  };
}

describe("reportMode", () => {
  it("defaults to brief", () => {
    expect(reportMode(undefined)).toBe("brief");
    expect(reportMode({ report: "full" })).toBe("full");
    expect(reportMode({ report: "none" })).toBe("none");
    expect(reportMode({ report: "weird" })).toBe("brief");
  });
});

describe("elementChanges", () => {
  it("names state, value and name changes", () => {
    expect(elementChanges(el(1, "checkbox", "Gift", { s: { checked: "false" } }), el(1, "checkbox", "Gift", { s: { checked: "true" } }))).toEqual([
      "unchecked -> checked",
    ]);
    expect(elementChanges(el(1, "textbox", "Email", { value: "" }), el(1, "textbox", "Email", { value: "a@b.c" }))).toEqual([
      'value "" -> "a@b.c"',
    ]);
    expect(elementChanges(el(1, "button", "Menu", { s: { expanded: "false" } }), el(1, "button", "Close", { s: { expanded: "true" } }))).toEqual([
      'name "Menu" -> "Close"',
      "collapsed -> expanded",
    ]);
    expect(elementChanges(el(1, "button", "Pay", { s: { disabled: "true" } }), el(1, "button", "Pay"))).toEqual(["disabled -> enabled"]);
    expect(elementChanges(el(1, "button", "Pay"), el(1, "button", "Pay"))).toEqual([]);
  });
});

describe("diffProbes", () => {
  it("finds added, removed and changed elements", () => {
    const before = probe([el(1, "button", "Open"), el(2, "link", "Help"), el(3, "checkbox", "A", { s: { checked: "false" } })]);
    const after = probe([el(1, "button", "Open"), el(3, "checkbox", "A", { s: { checked: "true" } }), el(4, "dialog", "Sign in")]);
    const diff = diffProbes(before, after);
    expect(diff.added.map((e) => e.id)).toEqual([4]);
    expect(diff.removed.map((e) => e.id)).toEqual([2]);
    expect(diff.changed).toEqual([{ el: after.els[1], changes: ["unchecked -> checked"] }]);
    expect(diff.newDocument).toBe(false);
  });

  it("doesn't call elements that only scrolled into view new", () => {
    const before = probe([el(1, "button", "Top")], { visible: [1, 2] });
    const after = probe([el(2, "button", "Below")], { scroll: [0, 500], visible: [1, 2] });
    const diff = diffProbes(before, after);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.inView.map((e) => e.id)).toEqual([2]);
    expect(diff.scrolled).toEqual({ fromX: 0, fromY: 0, toX: 0, toY: 500 });
  });

  it("announces new alerts and status text", () => {
    const before = probe([el(1, "status", "")]);
    const after = probe([el(1, "status", "Saved"), el(2, "alert", "Card declined")]);
    const diff = diffProbes(before, after);
    expect(diff.announced.map((e) => e.name)).toEqual(["Saved", "Card declined"]);
    expect(diff.added).toEqual([]);
    expect(diff.changed).toEqual([]);
  });

  it("has nothing to compare after a new document", () => {
    const diff = diffProbes(probe([el(1, "link", "Go")]), probe([el(1, "heading", "Done")], { token: "doc2" }));
    expect(diff.newDocument).toBe(true);
    expect(diff.inView).toEqual([]);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });

  it("skips the target", () => {
    const diff = diffProbes(probe([el(1, "button", "A")]), probe([]), new Set([1]));
    expect(diff.removed).toEqual([]);
  });
});

describe("elementAt", () => {
  it("picks the smallest control under the point, not landmarks", () => {
    const p = probe([
      { id: 1, role: "main", name: "", box: [0, 0, 800, 600] },
      { id: 2, role: "form", name: "", box: [0, 0, 400, 400] },
      { id: 3, role: "dialog", name: "D", box: [10, 10, 300, 300] },
      { id: 4, role: "button", name: "OK", box: [20, 20, 60, 20] },
    ]);
    expect(elementAt(p, 30, 30)?.id).toBe(4);
    expect(elementAt(p, 200, 200)?.id).toBe(3);
    expect(elementAt(p, 700, 500)).toBeUndefined();
  });
});

describe("effects sessions", () => {
  it("reports a checkbox's new state as the target", async () => {
    const f = env([
      probe([el(5, "checkbox", "Gift wrap", { s: { checked: "false" } })]),
      probe([el(5, "checkbox", "Gift wrap", { s: { checked: "true" } })]),
    ]);
    const s = await beginEffects(f.env, 1, Methods.Click, { ref: "e5" });
    const fx = await s.finish({ result: { ref: "e5", role: "checkbox", name: "Gift wrap" } });
    expect(fx?.target).toEqual({ ref: "e5", role: "checkbox", name: "Gift wrap", states: ["checked"], changes: ["unchecked -> checked"] });
    expect(fx?.noChange).toBeUndefined();
    expect(f.calls[0]).toBe('probe {"include":[5]}');
    expect(f.listeners()).toBe(0);
  });

  it("says when nothing visible changed", async () => {
    const page = probe([el(1, "button", "Nothing"), el(2, "heading", "Title")]);
    const f = env([page, page]);
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 50, y: 40 });
    const fx = await s.finish({ result: { point: { x: 50, y: 40 } } });
    expect(fx).toEqual({ target: { ref: "e1", role: "button", name: "Nothing", changes: [] }, noChange: true });
  });

  it("lists a modal's contents with refs, dialog first", async () => {
    const f = env([
      probe([el(1, "button", "Sign in")]),
      probe([el(1, "button", "Sign in"), el(2, "textbox", "Email", { value: "" }), el(3, "dialog", "Welcome back")]),
    ]);
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 10, y: 35 });
    const fx = await s.finish({ result: {} });
    expect(fx?.added).toEqual([
      { ref: "e3", role: "dialog", name: "Welcome back" },
      { ref: "e2", role: "textbox", name: "Email", value: "" },
    ]);
  });

  it("caps page changes and counts the rest", async () => {
    const many = Array.from({ length: 40 }, (_, i) => el(100 + i, "link", `Item ${i}`));
    const f = env([probe([]), probe(many)]);
    const fx = await (await beginEffects(f.env, 1, Methods.Scroll, {})).finish({ result: {} });
    expect(fx?.added).toHaveLength(EFFECTS_BRIEF_LINES);
    expect(fx?.more).toBe(40 - EFFECTS_BRIEF_LINES);
    const g = env([probe([]), probe(many)]);
    const full = await (await beginEffects(g.env, 1, Methods.Scroll, { report: "full" })).finish({ result: {} });
    expect(full?.added).toHaveLength(40);
    expect(full?.more).toBeUndefined();
  });

  it("reports navigation and the new page's first heading, not its elements", async () => {
    const f = env([
      probe([el(1, "link", "Checkout")]),
      probe([el(1, "link", "Home"), el(2, "heading", "Checkout"), el(3, "heading", "Items"), el(4, "button", "Pay")], {
        token: "doc2",
        url: "https://shop.test/checkout",
        title: "Checkout",
      }),
    ]);
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 10, y: 35 });
    const fx = await s.finish({ result: {} });
    expect(fx).toEqual({
      navigated: { from: "https://shop.test/", to: "https://shop.test/checkout", title: "Checkout", newDocument: true },
      pageHeading: { ref: "e2", role: "heading", name: "Checkout" },
    });
  });

  it("navigation wins over a same-page diff (history change), keeping alerts", async () => {
    const f = env([
      probe([el(1, "link", "Tab B"), el(2, "status", "")]),
      probe([el(1, "link", "Tab B"), el(2, "status", "Loaded"), el(3, "heading", "B"), el(4, "button", "New")], {
        url: "https://shop.test/b",
      }),
    ]);
    const fx = await (await beginEffects(f.env, 1, Methods.Click, { x: 10, y: 35 })).finish({ result: {} });
    expect(fx?.navigated).toEqual({ from: "https://shop.test/", to: "https://shop.test/b", title: "Shop", newDocument: false });
    expect(fx?.pageHeading).toEqual({ ref: "e3", role: "heading", name: "B" });
    expect(fx?.announced).toEqual([{ role: "status", name: "Loaded" }]);
    expect(fx?.added).toBeUndefined();
    expect(fx?.inView).toBeUndefined();
    expect(fx?.more).toBeUndefined();
  });

  it("reports new tabs and whether they are in the Hermes group", async () => {
    const page = probe([el(1, "link", "Docs")]);
    const f = env([page, page]);
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 10, y: 35 });
    f.open(9);
    f.open(10, 99); // someone else's tab
    const fx = await s.finish({ result: {} });
    expect(fx?.tabsOpened).toEqual([{ tabId: 9, url: "https://other.test/", inHermesGroup: true }]);
    expect(fx?.noChange).toBeUndefined();
  });

  it("reports a blocking dialog without touching the page", async () => {
    const f = env([probe([el(1, "button", "Delete")])]);
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 10, y: 35 });
    const dialog: DialogInfo = { type: "confirm", message: "Delete everything?", url: "https://shop.test/" } as DialogInfo;
    const fx = await s.finish({ dialog });
    expect(fx).toEqual({ dialog: { type: "confirm", message: "Delete everything?" } });
    expect(f.calls).toHaveLength(1);
  });

  it("reports a dialog Firefox answered at once", async () => {
    const page = probe([el(1, "button", "Delete")]);
    let current: DialogInfo | undefined;
    const f = env([page, page], { currentDialog: () => current });
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 10, y: 35 });
    current = { type: "confirm", message: "Sure?", answered: "accepted" } as DialogInfo;
    const fx = await s.finish({ result: {} });
    expect(fx?.dialog).toEqual({ type: "confirm", message: "Sure?", answered: "accepted" });
  });

  it("reports a closed tab", async () => {
    const f = env([probe([])]);
    const s = await beginEffects(f.env, 1, Methods.Click, { x: 1, y: 1 });
    f.close(1);
    expect(await s.finish({ result: {} })).toEqual({ tabClosed: true });
  });

  it("shows where focus moved, and the target's value after typing", async () => {
    const f = env([
      probe([el(5, "textbox", "Search", { value: "" })], { focus: el(5, "textbox", "Search", { value: "" }) }),
      probe([el(5, "textbox", "Search", { value: "shoes" }), el(6, "listbox", "Suggestions")], {
        focus: el(5, "textbox", "Search", { value: "shoes" }),
      }),
    ]);
    const fx = await (await beginEffects(f.env, 1, Methods.Type, { text: "shoes" })).finish({ result: {} });
    expect(fx?.target).toMatchObject({ ref: "e5", value: "shoes", changes: ['value "" -> "shoes"'] });
    expect(fx?.focus).toBeUndefined();
    expect(fx?.added).toEqual([{ ref: "e6", role: "listbox", name: "Suggestions" }]);
  });

  it("notes when the page couldn't be read, and never throws", async () => {
    const f = env([]);
    const fx = await (await beginEffects(f.env, 1, Methods.Click, { x: 1, y: 1 })).finish({ result: {} });
    expect(fx?.note).toMatch(/could not be read/);
    expect(fx?.noChange).toBeUndefined();
  });

  it("skips the page for navigate on a tab Hermes doesn't hold", async () => {
    const f = env([]);
    const s = await beginEffects(f.env, 1, Methods.Navigate, { url: "https://x.test/" }, { probePage: false });
    const fx = await s.finish({ result: {} });
    expect(f.calls).toEqual([]);
    expect(fx).toEqual({ navigated: { from: "https://shop.test/", to: "https://shop.test/", title: "Shop", newDocument: true } });
  });
});
