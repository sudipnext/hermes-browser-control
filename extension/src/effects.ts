// Effects reports: what an action did, measured around it. A session starts
// just before the action (a cheap probe of the page, effects-probe.ts, and
// listeners for new and closed tabs) and finishes after the page settled
// (a second probe, diffed against the first). Pure apart from the injected
// EffectsEnv, which the background wires to the driver and the tabs API.
import {
  EFFECTS_BRIEF_LINES,
  EFFECTS_FULL_LINES,
  Methods,
  type DialogInfo,
  type EffectChange,
  type EffectElement,
  type Effects,
  type EffectsReport,
  type EffectTab,
} from "@hermes-browser-control/shared";
import type { ProbeElement, ProbeOptions, ProbeResult } from "./effects-probe.js";

/** Actions that report effects (unless called with report: "none"). */
export const EFFECTS_METHODS = new Set<string>([
  Methods.Click,
  Methods.MouseMove,
  Methods.Drag,
  Methods.Scroll,
  Methods.Type,
  Methods.Key,
  Methods.FormInput,
  Methods.Navigate,
  // One report for the whole batch (its steps run with report "none").
  Methods.Batch,
]);

/** A probe or tab lookup slower than this is given up (the action still happened). */
export const EFFECTS_STEP_TIMEOUT_MS = 1_500;

const LIVE_ROLES = new Set(["alert", "status", "log"]);
const LANDMARK_ROLES = new Set([
  "banner", "main", "navigation", "contentinfo", "complementary", "search", "form", "region",
]);

export interface EffectsTabInfo {
  url: string;
  title: string;
  groupId?: number;
}

/** What a session needs from the browser. */
export interface EffectsEnv {
  /** Run the page probe in the tab's top document. */
  probe(tabId: number, options: ProbeOptions): Promise<ProbeResult>;
  /** The probe id of a ref's element (no re-resolution), if it is live. */
  probeIdOfRef(tabId: number, ref: string): Promise<number | undefined>;
  /** Refs for probe ids (from a fresh internal snapshot); the agent sees them now, so they count as issued. */
  refsFor(tabId: number, ids: number[]): Promise<Map<number, string>>;
  tabInfo(tabId: number): Promise<EffectsTabInfo | undefined>;
  isHermesGroup(groupId: number): Promise<boolean>;
  /** Subscribe; returns the unsubscribe. */
  onTabCreated(listener: (tab: { id?: number; openerTabId?: number }) => void): () => void;
  onTabRemoved(listener: (tabId: number) => void): () => void;
  /** The dialog last seen on the tab (Firefox, where dialogs don't block). */
  currentDialog?(tabId: number): DialogInfo | undefined;
}

export function reportMode(params: unknown): EffectsReport {
  const r = (params as { report?: unknown } | undefined)?.report;
  return r === "full" || r === "none" ? r : "brief";
}

export const wantsEffects = (method: string, params: unknown) =>
  EFFECTS_METHODS.has(method) && reportMode(params) !== "none";

function withTimeout<T>(p: Promise<T>, ms = EFFECTS_STEP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function attempt<T>(p: () => Promise<T>): Promise<T | undefined> {
  try {
    return await withTimeout(p());
  } catch {
    return undefined;
  }
}

// --- States ------------------------------------------------------------------------

const STATE_WORDS: Record<string, Record<string, string>> = {
  checked: { true: "checked", false: "unchecked", mixed: "partly checked" },
  selected: { true: "selected", false: "not selected" },
  expanded: { true: "expanded", false: "collapsed" },
  pressed: { true: "pressed", false: "not pressed", mixed: "partly pressed" },
  disabled: { true: "disabled" },
  invalid: { true: "invalid" },
};
/** The word when a state goes away (disabled -> enabled). */
const STATE_ABSENT: Record<string, string> = { disabled: "enabled", invalid: "valid" };

function stateWord(key: string, value: string | undefined): string | undefined {
  if (value === undefined) return STATE_ABSENT[key];
  return STATE_WORDS[key]?.[value] ?? `${key}=${value}`;
}

export function stateWords(s: Record<string, string> | undefined): string[] {
  if (!s) return [];
  return Object.entries(s)
    .map(([k, v]) => stateWord(k, v))
    .filter((w): w is string => !!w);
}

const quote = (s: string) => JSON.stringify(s);

/** How an element differs between two probes: ["unchecked -> checked", 'value "" -> "a"']. */
export function elementChanges(before: ProbeElement, after: ProbeElement): string[] {
  const out: string[] = [];
  if (before.name !== after.name && !LIVE_ROLES.has(after.role)) out.push(`name ${quote(before.name)} -> ${quote(after.name)}`);
  if ((before.value ?? "") !== (after.value ?? "") && (before.value !== undefined || after.value !== undefined)) {
    out.push(`value ${quote(before.value ?? "")} -> ${quote(after.value ?? "")}`);
  }
  const keys = new Set([...Object.keys(before.s ?? {}), ...Object.keys(after.s ?? {})]);
  for (const k of keys) {
    const a = before.s?.[k];
    const b = after.s?.[k];
    if (a === b) continue;
    const from = stateWord(k, a) ?? `no ${k}`;
    const to = stateWord(k, b) ?? `no ${k}`;
    out.push(`${from} -> ${to}`);
  }
  return out;
}

function toElement(el: ProbeElement, refs: Map<number, string>, ref?: string): EffectElement {
  const out: EffectElement = { role: el.role, name: el.name };
  const r = ref ?? refs.get(el.id);
  if (r) out.ref = r;
  if (el.value !== undefined) out.value = el.value;
  const states = stateWords(el.s);
  if (states.length) out.states = states;
  return out;
}

// --- Diff --------------------------------------------------------------------------

export interface PageDiff {
  newDocument: boolean;
  scrolled?: Effects["scrolled"];
  announced: ProbeElement[];
  added: ProbeElement[];
  changed: Array<{ el: ProbeElement; changes: string[] }>;
  removed: ProbeElement[];
  inView: ProbeElement[];
}

/**
 * Diff two probes of the same tab. Elements count as added only if they were
 * nowhere visible before (so ones that merely scrolled into view aren't),
 * and as removed only if they are nowhere visible after. Alerts and status
 * messages that appear or change text are "announced". After a scroll,
 * `inView` lists what is now in the viewport (that wasn't). A new document
 * has nothing to compare: its diff is empty (the report names its first
 * heading instead). `skip` leaves elements out (the target, reported on its own).
 */
export function diffProbes(before: ProbeResult, after: ProbeResult, skip: Set<number> = new Set()): PageDiff {
  if (before.token !== after.token) return emptyDiff(true);
  const inViewAfter = after.els.filter((e) => !e.out);
  const beforeById = new Map(before.els.map((e) => [e.id, e]));
  const beforeInView = new Set(before.els.filter((e) => !e.out).map((e) => e.id));
  const visibleBefore = new Set(before.visible);
  const visibleAfter = new Set(after.visible);
  const diff = emptyDiff(false);
  const [bx, by] = before.scroll;
  const [ax, ay] = after.scroll;
  if (bx !== ax || by !== ay) diff.scrolled = { fromX: bx, fromY: by, toX: ax, toY: ay };

  for (const el of inViewAfter) {
    if (skip.has(el.id)) continue;
    const prior = beforeById.get(el.id);
    const live = LIVE_ROLES.has(el.role);
    if (!prior && !visibleBefore.has(el.id)) {
      if (live) {
        if (el.name) diff.announced.push(el);
      } else {
        diff.added.push(el);
      }
      continue;
    }
    if (prior) {
      if (live && el.name && el.name !== prior.name) diff.announced.push(el);
      const changes = elementChanges(prior, el);
      if (changes.length) diff.changed.push({ el, changes });
      continue;
    }
    // Visible before but outside the viewport: it came into view.
    if (diff.scrolled && !beforeInView.has(el.id)) diff.inView.push(el);
  }
  for (const el of before.els) {
    if (el.out || skip.has(el.id)) continue;
    if (!visibleAfter.has(el.id) && !LIVE_ROLES.has(el.role)) diff.removed.push(el);
  }
  return diff;
}

function emptyDiff(newDocument: boolean): PageDiff {
  return { newDocument, announced: [], added: [], changed: [], removed: [], inView: [] };
}

/** The first heading in the viewport (document order). */
export function firstHeadingInView(probe: ProbeResult): ProbeElement | undefined {
  return probe.els.find((e) => !e.out && e.role === "heading" && e.name);
}

/** A dialog that opened usually adds its contents too: list the dialog, then the rest. */
function byImportance(a: ProbeElement, b: ProbeElement): number {
  const rank = (e: ProbeElement) => (e.role === "dialog" || e.role === "alertdialog" ? 0 : e.role === "heading" ? 1 : 2);
  return rank(a) - rank(b);
}

// --- Sessions ----------------------------------------------------------------------

export interface FinishInput {
  /** The handler's result (absent when it threw DialogInterrupt). */
  result?: unknown;
  /** The action opened a dialog that blocks the page (Chrome): don't touch the page. */
  dialog?: DialogInfo;
}

export interface EffectsSession {
  finish(input: FinishInput): Promise<Effects | undefined>;
  dispose(): void;
}

const POINTER_METHODS = new Set<string>([Methods.Click, Methods.MouseMove, Methods.Drag]);

/** The element at a viewport point in a probe: the smallest non-landmark box containing it. */
export function elementAt(probe: ProbeResult, x: number, y: number): ProbeElement | undefined {
  let best: ProbeElement | undefined;
  let bestArea = Infinity;
  for (const el of probe.els) {
    if (el.out || LANDMARK_ROLES.has(el.role) || LIVE_ROLES.has(el.role)) continue;
    const [ex, ey, w, h] = el.box;
    if (x < ex || y < ey || x > ex + w || y > ey + h) continue;
    const area = w * h;
    if (area < bestArea) {
      best = el;
      bestArea = area;
    }
  }
  return best;
}

/**
 * Start measuring an action on `tabId`: probe the page and watch for tabs.
 * Never throws: whatever can't be measured is left out (with a note).
 */
export async function beginEffects(
  env: EffectsEnv,
  tabId: number,
  method: string,
  params: unknown,
  options: { probePage?: boolean } = {},
): Promise<EffectsSession> {
  const probePage = options.probePage !== false;
  const mode = reportMode(params);
  const p = (params ?? {}) as { ref?: unknown; x?: unknown; y?: unknown; fromX?: unknown; fromY?: unknown };
  const opened: number[] = [];
  let closed = false;
  const offCreated = env.onTabCreated((tab) => {
    if (tab.id !== undefined && tab.openerTabId === tabId) opened.push(tab.id);
  });
  const offRemoved = env.onTabRemoved((id) => {
    if (id === tabId) closed = true;
  });
  const dispose = () => {
    offCreated();
    offRemoved();
  };
  const dialogBefore = env.currentDialog?.(tabId);

  const tabBefore = await attempt(() => env.tabInfo(tabId));
  let before: ProbeResult | undefined;
  let targetId: number | undefined;
  if (method !== Methods.Navigate && probePage) {
    if (typeof p.ref === "string") targetId = await attempt(() => env.probeIdOfRef(tabId, p.ref as string));
    before = await attempt(() => env.probe(tabId, targetId !== undefined ? { include: [targetId] } : {}));
    if (before && targetId === undefined) {
      if (POINTER_METHODS.has(method) && typeof p.x === "number" && typeof p.y === "number") {
        targetId = elementAt(before, p.x, p.y)?.id;
      } else if (method === Methods.Drag && typeof p.fromX === "number" && typeof p.fromY === "number") {
        targetId = elementAt(before, p.fromX, p.fromY)?.id;
      } else if ((method === Methods.Type || method === Methods.Key) && p.ref === undefined) {
        targetId = before.focus?.id;
      }
    }
  }

  async function finish(input: FinishInput): Promise<Effects | undefined> {
    dispose();
    const effects: Effects = {};
    const notes: string[] = [];
    const acted = (input.result && typeof input.result === "object" ? input.result : {}) as {
      ref?: unknown;
      role?: unknown;
      name?: unknown;
    };

    // Tabs opened or closed.
    if (opened.length) {
      const tabsOpened: EffectTab[] = [];
      for (const id of opened) {
        const info = await attempt(() => env.tabInfo(id));
        if (!info) continue;
        const inGroup = info.groupId !== undefined && info.groupId >= 0 ? await attempt(() => env.isHermesGroup(info.groupId!)) : false;
        tabsOpened.push({ tabId: id, url: info.url, inHermesGroup: inGroup === true });
      }
      if (tabsOpened.length) effects.tabsOpened = tabsOpened;
    }
    if (closed) {
      effects.tabClosed = true;
      return effects;
    }

    // A dialog.
    const dialogAfter = input.dialog ?? env.currentDialog?.(tabId);
    if (dialogAfter && dialogAfter !== dialogBefore) {
      effects.dialog = {
        type: dialogAfter.type,
        message: dialogAfter.message,
        ...(dialogAfter.answered ? { answered: dialogAfter.answered } : {}),
      };
    }
    // A blocking dialog: the page can't answer until it's handled.
    if (input.dialog) {
      if (tabBefore) {
        const now = await attempt(() => env.tabInfo(tabId));
        if (now && now.url !== tabBefore.url) {
          effects.navigated = { from: tabBefore.url, to: now.url, newDocument: true };
        }
      }
      return effects;
    }

    // The ref the action reports wins over the one guessed before.
    if (typeof acted.ref === "string" && acted.ref !== p.ref) {
      targetId = (await attempt(() => env.probeIdOfRef(tabId, acted.ref as string))) ?? targetId;
    }
    const after = !probePage ? undefined : await attempt(() => env.probe(tabId, targetId !== undefined ? { include: [targetId] } : {}));

    // Navigation.
    const tabAfter = after ? { url: after.url, title: after.title } : await attempt(() => env.tabInfo(tabId));
    const fromUrl = before?.url ?? tabBefore?.url;
    const newDocument = method === Methods.Navigate || !!(before && after && before.token !== after.token);
    if (tabAfter && fromUrl !== undefined && (tabAfter.url !== fromUrl || newDocument)) {
      effects.navigated = {
        from: fromUrl,
        to: tabAfter.url,
        ...(tabAfter.title ? { title: tabAfter.title } : {}),
        newDocument,
      };
    }

    if (!after) {
      if (probePage) effects.note = "the page could not be read after the action";
      return effects;
    }
    if (!before && method !== Methods.Navigate) notes.push("the page could not be read before the action, so changes are unknown");

    // The target.
    // Probe ids are per document: after a new page loaded, the target is gone.
    const sameDoc = !!before && before.token === after.token;
    const targetBefore = targetId !== undefined ? before?.els.find((e) => e.id === targetId) : undefined;
    const targetAfter = targetId !== undefined && sameDoc ? after.els.find((e) => e.id === targetId) : undefined;

    // The page diff. After a navigation the page's elements aren't listed
    // (the whole new page, which find or read_page shows better): only its
    // first heading. A same-page history change counts too: navigation wins.
    const skip = new Set<number>(targetId !== undefined && sameDoc ? [targetId] : []);
    const diff = before ? diffProbes(before, after, skip) : emptyDiff(true);
    if (effects.navigated) {
      diff.added = [];
      diff.changed = [];
      diff.removed = [];
      diff.inView = [];
    }
    if (diff.scrolled) effects.scrolled = diff.scrolled;
    const heading = effects.navigated ? firstHeadingInView(after) : undefined;

    // Focus.
    const focusMoved = sameDoc && after.focus && after.focus.id !== before?.focus?.id && after.focus.id !== targetId;
    const showFocus = after.focus && (mode === "full" || (focusMoved && sameDoc));

    // Caps: page-change lines in priority order.
    const limit = mode === "full" ? EFFECTS_FULL_LINES : EFFECTS_BRIEF_LINES;
    let room = limit;
    let more = 0;
    const take = <T>(list: T[]): T[] => {
      const kept = list.slice(0, Math.max(room, 0));
      more += list.length - kept.length;
      room -= kept.length;
      return kept;
    };
    const announced = take(diff.announced);
    const changed = take(diff.changed);
    const added = take([...diff.added].sort(byImportance));
    const removed = take(diff.removed);
    const inView = take(diff.inView);

    // Refs for what is shown (not for removed elements: they're gone).
    const want = new Set<number>();
    const actedRef = typeof acted.ref === "string" ? acted.ref : typeof p.ref === "string" ? p.ref : undefined;
    if (targetAfter && !actedRef) want.add(targetAfter.id);
    if (showFocus && after.focus) want.add(after.focus.id);
    for (const e of added) want.add(e.id);
    for (const c of changed) want.add(c.el.id);
    for (const e of inView) want.add(e.id);
    if (heading) want.add(heading.id);
    const refs = want.size ? ((await attempt(() => env.refsFor(tabId, [...want]))) ?? new Map<number, string>()) : new Map<number, string>();

    if (targetId !== undefined && sameDoc && (targetAfter || targetBefore)) {
      const now = targetAfter ?? targetBefore!;
      const target: EffectChange & { gone?: boolean } = {
        ...toElement(now, refs, targetAfter && actedRef ? actedRef : undefined),
        changes: targetBefore && targetAfter ? elementChanges(targetBefore, targetAfter) : [],
      };
      if (!targetAfter && sameDoc) {
        target.gone = true;
        delete target.states;
        delete target.value;
      }
      effects.target = target;
    }
    if (showFocus && after.focus) effects.focus = toElement(after.focus, refs);
    if (announced.length) effects.announced = announced.map((e) => ({ role: e.role, name: e.name }));
    if (added.length) effects.added = added.map((e) => toElement(e, refs));
    if (changed.length) effects.changed = changed.map((c) => ({ ...toElement(c.el, refs), changes: c.changes }));
    if (removed.length) effects.removed = removed.map((e) => toElement(e, new Map()));
    if (inView.length) effects.inView = inView.map((e) => toElement(e, refs));
    if (heading) effects.pageHeading = toElement(heading, refs);
    if (more > 0) effects.more = more;
    if (after.capped && !effects.navigated) notes.push("the page is large: only part of it was compared");

    const targetChanged = (effects.target?.changes.length ?? 0) > 0 || effects.target?.gone === true;
    if (
      !effects.navigated &&
      !effects.tabsOpened &&
      !effects.dialog &&
      !effects.scrolled &&
      !targetChanged &&
      !focusMoved &&
      !effects.announced &&
      !effects.added &&
      !effects.changed &&
      !effects.removed &&
      !effects.more &&
      before
    ) {
      effects.noChange = true;
    }
    if (notes.length) effects.note = notes.join("; ");
    return effects;
  }

  return { finish, dispose };
}
