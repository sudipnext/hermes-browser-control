// wait_for: wait until every given condition holds, on events rather than
// sleeps. The DOM side runs in the page (pageWaitFor: a MutationObserver plus
// navigation, load and transition events, re-checking at most every
// CHECK_SPACING_MS); requests and navigations come from the settle sources
// (settle.ts / cdp-activity.ts). Polling (POLL_MS) is used only where no event
// exists: URL changes in pages without the Navigation API.
//
// A cross-document navigation ends the page probe; the orchestrator waits for
// the new document and runs it again, so url conditions survive navigations.
import {
  ErrorCodes,
  MethodError,
  NETWORK_IDLE_MS,
  describeConditions,
  parseWaitFor,
  type WaitForResult,
  type WaitSpec,
  type WaitTimeoutData,
} from "@hermes-browser-control/shared";
import type { SettleWatch } from "./settle.js";

/** Minimum spacing of condition checks in the page (innerText forces layout). */
export const CHECK_SPACING_MS = 50;
/** URL polling interval where the Navigation API is missing. */
export const POLL_MS = 100;
/** After the page went away under the probe, look again this soon (unless a navigation event comes first). */
const GONE_RETRY_MS = 100;

/** The conditions the page checks itself, as sent to pageWaitFor. */
export interface PageWaitSpec {
  text?: string;
  textGone?: string;
  selector?: string;
  selectorGone?: string;
  /** `this` (Chrome) or agentRef (Firefox) must be visible. */
  ref?: boolean;
  /** `this` / agentRef must be removed or hidden. */
  refGone?: boolean;
  /** Firefox: the dom-agent's element id and registry token for the ref. */
  agentRef?: { id: number; token: string };
  url?: { source: string; flags: string };
  title?: string;
  /** Firefox's networkIdle: the document loaded and no resource finished loading for this long. */
  resourceQuietMs?: number;
}

/** Condition keys pageWaitFor reports as pending. */
export type PageCondition = "text" | "textGone" | "selector" | "selectorGone" | "ref" | "refGone" | "url" | "title" | "networkIdle";

export type PageWaitOutcome =
  | { ok: true; url: string; title: string }
  | { ok: false; url: string; title: string; pending: PageCondition[]; snippet: string }
  | { ok: false; invalidSelector: string };

/**
 * Runs in the page (Runtime.evaluate / callFunctionOn with the ref's element
 * as `this`, or scripting.executeScript in Firefox's isolated world).
 * Resolves once every condition holds, or with what is still pending at
 * maxMs (0: check once). Self-contained: no references outside it.
 */
export function pageWaitFor(this: unknown, spec: PageWaitSpec, maxMs: number): Promise<PageWaitOutcome> {
  // eslint-disable-next-line @typescript-eslint/no-this-alias
  const self = this;
  return new Promise((resolve) => {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const rawText = () => {
      const root = document.body ?? document.documentElement;
      if (!root) return "";
      return ((root as HTMLElement).innerText ?? root.textContent ?? "").replace(/\s+/g, " ").trim();
    };
    for (const sel of [spec.selector, spec.selectorGone]) {
      if (sel === undefined) continue;
      try {
        document.querySelector(sel);
      } catch (err) {
        resolve({ ok: false, invalidSelector: `${sel}: ${(err as Error).message}` });
        return;
      }
    }
    let el: Element | null = typeof Element !== "undefined" && self instanceof Element ? self : null;
    const lookupRef = () => {
      if (!spec.agentRef) return;
      try {
        const agent = (globalThis as unknown as { __hermesDom?: { refElement?: (id: number, token: string) => Element | null } })
          .__hermesDom;
        el = agent?.refElement?.(spec.agentRef.id, spec.agentRef.token) ?? null;
      } catch {
        el = null;
      }
    };
    lookupRef();
    const visible = (e: Element) => {
      if (!e.isConnected) return false;
      const check = (e as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
      if (typeof check === "function") return check.call(e, { visibilityProperty: true });
      return e.getClientRects().length > 0;
    };
    const anyVisible = (sel: string) => {
      for (const e of document.querySelectorAll(sel)) if (visible(e)) return true;
      return false;
    };
    let lastResource = 0;
    try {
      for (const entry of performance.getEntriesByType("resource")) {
        lastResource = Math.max(lastResource, (entry as PerformanceResourceTiming).responseEnd);
      }
    } catch {
      // No timing: count from now.
    }
    const pending = (): PageCondition[] => {
      const out: PageCondition[] = [];
      let text: string | undefined;
      const lower = () => (text ??= rawText().toLowerCase());
      if (spec.text !== undefined && !lower().includes(norm(spec.text))) out.push("text");
      if (spec.textGone !== undefined && lower().includes(norm(spec.textGone))) out.push("textGone");
      if (spec.selector !== undefined && !anyVisible(spec.selector)) out.push("selector");
      if (spec.selectorGone !== undefined && anyVisible(spec.selectorGone)) out.push("selectorGone");
      if (spec.ref && !(el && visible(el))) out.push("ref");
      if (spec.refGone && el && visible(el)) out.push("refGone");
      if (spec.url && !new RegExp(spec.url.source, spec.url.flags).test(location.href)) out.push("url");
      if (spec.title !== undefined && !norm(document.title).includes(norm(spec.title))) out.push("title");
      if (
        spec.resourceQuietMs !== undefined &&
        (document.readyState !== "complete" || performance.now() - lastResource < spec.resourceQuietMs)
      ) {
        out.push("networkIdle");
      }
      return out;
    };
    const snippet = () => {
      const raw = rawText();
      const lower = raw.toLowerCase();
      const needle = spec.text ?? spec.textGone;
      let at = -1;
      if (needle !== undefined) {
        const words = norm(needle).split(" ");
        // The longest leading part of the expected text that is on the page, else its first longer word.
        for (let k = words.length; k > 0 && at < 0; k--) at = lower.indexOf(words.slice(0, k).join(" "));
        for (const w of words) {
          if (at >= 0) break;
          if (w.length >= 3) at = lower.indexOf(w);
        }
      }
      if (at < 0) return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
      const start = Math.max(0, at - 80);
      const end = Math.min(raw.length, at + 120);
      return `${start > 0 ? "…" : ""}${raw.slice(start, end)}${end < raw.length ? "…" : ""}`;
    };

    const cleanups: Array<() => void> = [];
    let done = false;
    const finish = (timedOut: boolean) => {
      if (done) return;
      done = true;
      for (const c of cleanups) c();
      const left = timedOut ? pending() : [];
      if (left.length === 0) resolve({ ok: true, url: location.href, title: document.title });
      else resolve({ ok: false, url: location.href, title: document.title, pending: left, snippet: snippet() });
    };
    let lastCheck = 0;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      scheduled = undefined;
      lastCheck = performance.now();
      if (pending().length === 0) finish(false);
    };
    const schedule = () => {
      if (done || scheduled !== undefined) return;
      scheduled = setTimeout(check, Math.max(0, lastCheck + 50 - performance.now()));
    };
    cleanups.push(() => clearTimeout(scheduled));

    if (maxMs <= 0) {
      finish(true);
      return;
    }
    const observer = new MutationObserver(schedule);
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    cleanups.push(() => observer.disconnect());
    // Changes no mutation shows: images and styles loading, CSS transitions and animations ending.
    for (const type of ["load", "transitionend", "animationend", "popstate", "hashchange"]) {
      document.addEventListener(type, schedule, true);
      window.addEventListener(type, schedule, true);
      cleanups.push(() => {
        document.removeEventListener(type, schedule, true);
        window.removeEventListener(type, schedule, true);
      });
    }
    if (spec.url) {
      const nav = (globalThis as unknown as { navigation?: EventTarget }).navigation;
      if (nav && typeof nav.addEventListener === "function") {
        nav.addEventListener("currententrychange", schedule);
        cleanups.push(() => nav.removeEventListener("currententrychange", schedule));
      } else {
        // history.pushState fires no event: poll the URL.
        let href = location.href;
        const poll = setInterval(() => {
          if (location.href !== href) {
            href = location.href;
            schedule();
          }
        }, 100);
        cleanups.push(() => clearInterval(poll));
      }
    }
    if (spec.resourceQuietMs !== undefined) {
      const quiet = spec.resourceQuietMs;
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const resourceSeen = () => {
        lastResource = performance.now();
        clearTimeout(quietTimer);
        quietTimer = setTimeout(schedule, quiet + 5);
      };
      try {
        const perf = new PerformanceObserver(resourceSeen);
        perf.observe({ type: "resource" });
        cleanups.push(() => perf.disconnect());
      } catch {
        // Not supported: readyState and the timer below decide.
      }
      quietTimer = setTimeout(schedule, Math.max(0, lastResource + quiet - performance.now()) + 5);
      document.addEventListener("readystatechange", schedule);
      cleanups.push(() => {
        clearTimeout(quietTimer);
        document.removeEventListener("readystatechange", schedule);
      });
    }
    const cap = setTimeout(() => finish(true), maxMs);
    cleanups.push(() => clearTimeout(cap));
    check();
  });
}

/** What wait_for needs from the browser driver. */
export interface WaitForDriver {
  /** Get the tab ready for page work without stopping a pending navigation. */
  prepareWait(tabId: number): Promise<void>;
  /**
   * Run pageWaitFor in the tab. `ref` is resolved to the element (stale_ref
   * if the page navigated since read_page). "gone": the document went away
   * (a navigation) before it answered.
   */
  pageWait(tabId: number, spec: PageWaitSpec, ref: string | undefined, maxMs: number): Promise<PageWaitOutcome | "gone">;
  /** Navigation and request tracking (settle.ts); seesRequests false means networkIdle is checked in the page. */
  watchSettle?(tabId: number): SettleWatch | undefined;
}

export interface WaitForTabs {
  resolveTab(tabId: unknown): Promise<{ id?: number; url?: string; title?: string }>;
}

function pageSpecOf(spec: WaitSpec, inPageNetworkIdle: boolean): PageWaitSpec {
  const p: PageWaitSpec = {};
  if (spec.text !== undefined) p.text = spec.text;
  if (spec.textGone !== undefined) p.textGone = spec.textGone;
  if (spec.selector !== undefined) p.selector = spec.selector;
  if (spec.selectorGone !== undefined) p.selectorGone = spec.selectorGone;
  if (spec.ref !== undefined) p.ref = true;
  if (spec.refGone !== undefined) p.refGone = true;
  if (spec.url) p.url = { source: spec.url.source, flags: spec.url.flags };
  if (spec.title !== undefined) p.title = spec.title;
  if (spec.networkIdle && inPageNetworkIdle) p.resourceQuietMs = NETWORK_IDLE_MS;
  return p;
}

const hasPageConditions = (p: PageWaitSpec) => Object.values(p).some((v) => v !== undefined && v !== false);

/** Resolves true once watch shows no navigation and no request in flight for idleMs; false at the deadline. */
function networkIdle(watch: SettleWatch, idleMs: number, deadline: number): Promise<boolean> {
  return new Promise((resolve) => {
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const busy = () => {
      const s = watch.state();
      return s.navigating || s.inFlight > 0;
    };
    const finish = (ok: boolean) => {
      clearTimeout(idleTimer);
      clearTimeout(cap);
      off();
      resolve(ok);
    };
    const update = () => {
      if (busy()) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      } else if (idleTimer === undefined) {
        idleTimer = setTimeout(() => finish(true), idleMs);
      }
    };
    const off = watch.onChange(update);
    const cap = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
    update();
  });
}

/** Wait until the document under the probe is back: a navigation event, or a short retry. */
function afterGone(watch: SettleWatch | undefined, deadline: number): Promise<void> {
  const ms = Math.min(GONE_RETRY_MS, Math.max(0, deadline - Date.now()));
  return new Promise((resolve) => {
    if (!watch) {
      setTimeout(resolve, ms);
      return;
    }
    const before = watch.state().navigating;
    const finish = () => {
      clearTimeout(timer);
      off();
      resolve();
    };
    const off = watch.onChange(() => {
      if (watch.state().navigating !== before) finish();
    });
    const timer = setTimeout(finish, ms);
  });
}

function timeoutError(
  tabId: number,
  spec: WaitSpec,
  pending: string[],
  where: { url: string; title: string; snippet: string },
  elapsedMs: number,
): MethodError {
  const data: WaitTimeoutData = { tabId, pending, ...where };
  const snippet = where.snippet ? ` Visible text: ${JSON.stringify(where.snippet)}.` : " The page shows no text.";
  const all = describeConditions(spec);
  const held = all.filter((c) => !pending.includes(c));
  return new MethodError(
    ErrorCodes.WaitTimeout,
    `waited ${elapsedMs} ms in tab ${tabId} and ${pending.join(", ")} still didn't hold` +
      `${held.length ? ` (${held.join(", ")} did)` : ""}; the tab shows ${JSON.stringify(where.title)} at ${where.url}.` +
      snippet,
    data,
  );
}

/** Condition names pageWaitFor reports -> the describeConditions() line for each. */
function describePending(spec: WaitSpec, keys: PageCondition[]): string[] {
  const lines = describeConditions(spec);
  const prefix: Record<PageCondition, string> = {
    text: "text ",
    textGone: "textGone ",
    selector: "selector ",
    selectorGone: "selectorGone ",
    ref: "ref ",
    refGone: "refGone ",
    url: "url ",
    title: "title ",
    networkIdle: "networkIdle",
  };
  return keys.map((k) => lines.find((l) => l.startsWith(prefix[k])) ?? k);
}

/** The page.waitFor handler. */
export class WaitForRunner {
  constructor(
    private readonly tabs: WaitForTabs,
    private readonly driver: WaitForDriver,
  ) {}

  async waitFor(params: unknown): Promise<WaitForResult> {
    const spec = parseWaitFor(params);
    const start = Date.now();
    const deadline = start + spec.timeoutMs;
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    const tabId = tab.id!;
    await this.driver.prepareWait(tabId);
    let watch: SettleWatch | undefined;
    try {
      watch = this.driver.watchSettle?.(tabId);
    } catch {
      watch = undefined;
    }
    try {
      return await this.run(tabId, spec, start, deadline, watch);
    } finally {
      watch?.dispose();
    }
  }

  private async run(tabId: number, spec: WaitSpec, start: number, deadline: number, watch: SettleWatch | undefined): Promise<WaitForResult> {
    const seesRequests = watch?.seesRequests === true;
    const page = pageSpecOf(spec, !seesRequests);
    let ref = spec.ref ?? spec.refGone;
    const extra: string[] = [];
    let last: { url: string; title: string; pending: string[]; snippet: string } | undefined;
    const left = () => Math.max(0, deadline - Date.now());

    const probe = async (maxMs: number): Promise<PageWaitOutcome | "gone"> => {
      try {
        return await this.driver.pageWait(tabId, page, ref, maxMs);
      } catch (err) {
        // refGone after a navigation: the element went with the old page.
        if (spec.refGone && err instanceof MethodError && err.code === ErrorCodes.StaleRef) {
          page.refGone = false;
          ref = undefined;
          extra.push(`refGone ${spec.refGone} (the page navigated)`);
          return this.driver.pageWait(tabId, page, ref, maxMs);
        }
        throw err;
      }
    };
    const checkPage = async (maxMs: number): Promise<boolean> => {
      if (!hasPageConditions(page)) return true;
      for (;;) {
        const out = await probe(maxMs === 0 ? 0 : left());
        if (out === "gone") {
          if (left() <= 0) return false;
          await afterGone(watch, deadline);
          continue;
        }
        if ("invalidSelector" in out) {
          throw new MethodError(ErrorCodes.InvalidParams, `the selector ${out.invalidSelector}`, undefined, {
            next: "Fix the CSS selector, or wait for text instead.",
          });
        }
        if (out.ok) {
          last = { url: out.url, title: out.title, pending: [], snippet: "" };
          return true;
        }
        last = { url: out.url, title: out.title, pending: describePending(spec, out.pending), snippet: out.snippet };
        return false;
      }
    };

    for (;;) {
      if (!(await checkPage(left()))) break;
      if (!spec.networkIdle || !seesRequests || !watch) return this.result(tabId, spec, extra, start, last);
      if (!(await networkIdle(watch, NETWORK_IDLE_MS, deadline))) {
        last = { ...(last ?? (await this.where(tabId))), pending: ["networkIdle"] };
        break;
      }
      // Everything must hold at once: look at the page again, without waiting.
      if (await checkPage(0)) return this.result(tabId, spec, extra, start, last);
      if (left() <= 0) break;
    }
    const where = last ?? { ...(await this.where(tabId)), pending: describeConditions(spec) };
    throw timeoutError(tabId, spec, where.pending.length ? where.pending : describeConditions(spec), where, Date.now() - start);
  }

  private async where(tabId: number): Promise<{ url: string; title: string; snippet: string }> {
    try {
      const out = await this.driver.pageWait(tabId, {}, undefined, 0);
      if (out !== "gone" && "url" in out) return { url: out.url, title: out.title, snippet: "" };
    } catch {
      // Fall back to what the tabs API knows.
    }
    const tab = await this.tabs.resolveTab(tabId).catch(() => ({ url: "", title: "" }));
    return { url: tab.url ?? "", title: tab.title ?? "", snippet: "" };
  }

  private async result(
    tabId: number,
    spec: WaitSpec,
    extra: string[],
    start: number,
    last: { url: string; title: string } | undefined,
  ): Promise<WaitForResult> {
    const where = last ?? (await this.where(tabId));
    const matched = describeConditions(spec).filter((c) => !extra.some((e) => e.startsWith(c)));
    return { tabId, matched: [...matched, ...extra], elapsedMs: Date.now() - start, url: where.url, title: where.title };
  }
}
