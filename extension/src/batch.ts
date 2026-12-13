// batch: run several known steps (click, type, form_input, navigate, ...) in
// one request. Everything that can be checked up front is checked before any
// step runs: the steps' shape, their tabs (in the Hermes group), the
// blocklist, and site approval for the pages the steps act on. Then the steps
// run in order through the normal (gated) handlers, each with its usual
// settle, and the batch stops at the first error, a JavaScript dialog, or a
// step that unexpectedly changed the tab's URL. One effects report covers the
// whole batch: the start tab before the first step against after the last.
import {
  BATCH_MAX_STEPS,
  BATCH_METHODS,
  ErrorCodes,
  MethodError,
  Methods,
  originKey,
  type BatchParams,
  type BatchResult,
  type BatchStep,
  type BatchStepOutcome,
  type DialogInfo,
  type Effects,
  type EffectsReport,
} from "@hermes-browser-control/shared";
import { EFFECTS_METHODS, wantsEffects, type EffectsSession } from "./effects.js";
import type { Handler } from "./handlers.js";
import { actionName, checksPage, needsApproval, type GateTabs } from "./site-guard.js";
import { normalizeUrl } from "./tabs.js";

export interface BatchDeps {
  /** The gated handler table; looked up when a step runs. */
  handlers: Map<string, Handler>;
  guard: {
    assertAllowed(url: string, what?: string): Promise<void>;
    requireApproval(tabId: number, url: string, action: string): Promise<void>;
  };
  tabs: GateTabs;
  /** Methods this browser doesn't support, with the error to give. */
  unsupported?: ReadonlyMap<string, Error>;
  /** Starts the batch's effects report on its start tab. */
  effects?: (tabId: number, method: string, params: unknown) => Promise<EffectsSession | undefined>;
  /** Before each step after the first: throws if the user pressed Stop meanwhile, waits out a pause. */
  checkpoint?: () => Promise<void>;
  /** The dialog last seen on a tab (Firefox, where dialogs don't block the action). */
  currentDialog?: (tabId: number) => DialogInfo | undefined;
}

const invalid = (message: string) => new MethodError(ErrorCodes.InvalidParams, message);

/** An error found while checking step `i`, prefixed so the agent knows which step; nothing ran. */
function stepError(step: BatchStep, i: number, err: unknown): MethodError {
  const prefix = `step ${i + 1} (${step.tool})`;
  if (err instanceof MethodError) {
    return new MethodError(err.code, `${prefix}: ${err.message}`, err.data, { ...(err.next ? { next: err.next } : {}), effect: "none" });
  }
  return new MethodError(ErrorCodes.Internal, `${prefix}: ${err instanceof Error ? err.message : String(err)}`, undefined, {
    effect: "none",
  });
}

/** Shape checks; the MCP server already validated each step's arguments against its tool. */
export function parseBatch(params: unknown): BatchParams {
  const p = (params ?? {}) as Record<string, unknown>;
  if (!Array.isArray(p.steps) || p.steps.length === 0) throw invalid("steps must be a non-empty array");
  if (p.steps.length > BATCH_MAX_STEPS) {
    throw invalid(`a batch holds at most ${BATCH_MAX_STEPS} steps (got ${p.steps.length}); split it`);
  }
  if (p.tabId !== undefined && !Number.isInteger(p.tabId)) throw invalid("tabId must be an integer");
  if (p.stopOnNavigation !== undefined && typeof p.stopOnNavigation !== "boolean") throw invalid("stopOnNavigation must be true or false");
  const steps = p.steps.map((raw, i): BatchStep => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const tool = typeof s.tool === "string" ? s.tool : String(s.method ?? "?");
    if (typeof s.method !== "string" || !BATCH_METHODS.includes(s.method)) {
      throw invalid(`step ${i + 1} (${tool}): a batch step can't call ${String(s.method)}`);
    }
    const params = s.params ?? {};
    if (typeof params !== "object" || Array.isArray(params)) throw invalid(`step ${i + 1} (${tool}): params must be an object`);
    const own = (params as { tabId?: unknown }).tabId;
    if (own !== undefined && !Number.isInteger(own)) throw invalid(`step ${i + 1} (${tool}): tabId must be an integer`);
    if (s.method === Methods.TabSelect && own === undefined) throw invalid(`step ${i + 1} (${tool}): tab_select needs a tabId`);
    return { tool, method: s.method, params: params as Record<string, unknown> };
  });
  const report = p.report === "full" || p.report === "none" ? (p.report as EffectsReport) : undefined;
  return {
    steps,
    ...(p.tabId !== undefined ? { tabId: p.tabId as number } : {}),
    ...(p.stopOnNavigation !== undefined ? { stopOnNavigation: p.stopOnNavigation as boolean } : {}),
    ...(report ? { report } : {}),
  };
}

/** The URL without its #fragment: a fragment change isn't a navigation. */
export function withoutHash(url: string): string {
  const at = url.indexOf("#");
  return at < 0 ? url : url.slice(0, at);
}

const tabUrl = (tab: { url?: string; pendingUrl?: string }) => tab.url || tab.pendingUrl || "";

interface Plan {
  /** The tab each step acts on. */
  tabs: number[];
}

/**
 * Check every step before any runs: its tab (in the Hermes group), the
 * blocklist for the pages it reads or acts on and the URLs it opens, and
 * then site approval for the pages it acts on (this may prompt the user).
 * Pages a step navigates to are checked as the step's target URL; after a
 * history step (back, forward) the page is unknown, so the step's own gate
 * checks it when it runs.
 */
export async function planBatch(batch: BatchParams, deps: BatchDeps): Promise<Plan> {
  const resolved = new Map<number | "default", { id: number; url: string }>();
  const resolve = async (tabId: number | undefined) => {
    const key = tabId ?? "default";
    let tab = resolved.get(key);
    if (!tab) {
      const t = await deps.tabs.resolveTab(tabId);
      tab = { id: t.id!, url: tabUrl(t) };
      resolved.set(key, tab);
      resolved.set(tab.id, tab);
    }
    return tab;
  };

  // Which tab each step acts on, and what page it will be on by then.
  const tabs: number[] = [];
  const pages: Array<string | undefined> = [];
  const opens: Array<string | undefined> = [];
  const urlOf = new Map<number, string | undefined>();
  let current = batch.tabId;
  for (const [i, step] of batch.steps.entries()) {
    const unsupported = deps.unsupported?.get(step.method);
    if (unsupported) throw stepError(step, i, unsupported);
    let tab: { id: number; url: string };
    try {
      tab = await resolve((step.params.tabId as number | undefined) ?? current);
    } catch (err) {
      throw stepError(step, i, err);
    }
    tabs.push(tab.id);
    if (!urlOf.has(tab.id)) urlOf.set(tab.id, tab.url);
    pages.push(urlOf.get(tab.id));
    if (step.method === Methods.TabSelect) current = tab.id;
    if (step.method === Methods.Navigate) {
      const { url, action } = step.params as { url?: unknown; action?: unknown };
      if (typeof url === "string") {
        try {
          opens[i] = normalizeUrl(url);
        } catch (err) {
          throw stepError(step, i, err);
        }
        urlOf.set(tab.id, opens[i]);
      } else if (action !== "reload") {
        urlOf.set(tab.id, undefined);
      }
    }
  }

  // The blocklist first: it never prompts.
  for (const [i, step] of batch.steps.entries()) {
    try {
      const page = pages[i];
      if (checksPage(step.method) && page !== undefined) await deps.guard.assertAllowed(page);
      const opened = opens[i];
      if (opened !== undefined) await deps.guard.assertAllowed(opened, "opening");
    } catch (err) {
      throw stepError(step, i, err);
    }
  }

  // Then approval, once per tab and site, naming what the batch will do there.
  const asks = new Map<string, { tabId: number; url: string; first: number; names: Set<string>; count: number }>();
  for (const [i, step] of batch.steps.entries()) {
    const page = pages[i];
    if (!needsApproval(step.method) || page === undefined) continue;
    const origin = originKey(page);
    if (origin === null) continue;
    const key = `${tabs[i]} ${origin}`;
    const ask = asks.get(key) ?? { tabId: tabs[i]!, url: page, first: i, names: new Set<string>(), count: 0 };
    ask.names.add(actionName(step.method));
    ask.count++;
    asks.set(key, ask);
  }
  for (const ask of asks.values()) {
    const what = ask.count === 1 ? [...ask.names][0]! : `run ${ask.count} steps (${[...ask.names].join(", ")})`;
    try {
      await deps.guard.requireApproval(ask.tabId, ask.url, what);
    } catch (err) {
      throw stepError(batch.steps[ask.first]!, ask.first, err);
    }
  }
  return { tabs };
}

function errorParts(err: unknown): NonNullable<BatchStepOutcome["error"]> {
  if (err instanceof MethodError) {
    return { code: err.code, message: err.message, ...(err.next ? { next: err.next } : {}), ...(err.effect ? { effect: err.effect } : {}) };
  }
  return { code: ErrorCodes.Internal, message: err instanceof Error ? err.message : String(err) };
}

async function finishEffects(session: EffectsSession | undefined, dialog: DialogInfo | undefined): Promise<Effects | undefined> {
  if (!session) return undefined;
  try {
    return await session.finish(dialog ? { dialog } : { result: {} });
  } catch {
    return undefined;
  } finally {
    session.dispose();
  }
}

/** Run a checked batch. Never throws for a step's failure: it is reported in the result. */
export async function runBatch(params: unknown, deps: BatchDeps): Promise<BatchResult> {
  const batch = parseBatch(params);
  const plan = await planBatch(batch, deps);
  const startTab = plan.tabs[0]!;
  const stopOnNavigation = batch.stopOnNavigation !== false;

  let fx: EffectsSession | undefined;
  if (deps.effects && wantsEffects(Methods.Batch, batch)) {
    try {
      fx = await deps.effects(startTab, Methods.Batch, batch);
    } catch {
      fx = undefined;
    }
  }

  const steps: BatchStepOutcome[] = batch.steps.map((s, i) => ({ step: i + 1, tool: s.tool, status: "skipped" }));
  const urlNow = async (tabId: number) => {
    try {
      return tabUrl(await deps.tabs.resolveTab(tabId));
    } catch {
      return undefined;
    }
  };
  let ran = 0;
  let stopped: BatchResult["stopped"];
  let blockingDialog: DialogInfo | undefined;

  for (const [i, step] of batch.steps.entries()) {
    const tabId = plan.tabs[i]!;
    const outcome = steps[i]!;
    outcome.tabId = tabId;
    if (i > 0 && deps.checkpoint) {
      try {
        await deps.checkpoint();
      } catch (err) {
        // Stop or a long pause: this step didn't run.
        outcome.status = "error";
        outcome.error = { ...errorParts(err), effect: "none" };
        stopped = { step: i + 1, reason: "error" };
        break;
      }
    }
    const before = await urlNow(tabId);
    const dialogBefore = deps.currentDialog?.(tabId);
    const handler = deps.handlers.get(step.method);
    const stepParams = { ...step.params, tabId, ...(EFFECTS_METHODS.has(step.method) ? { report: "none" } : {}) };
    ran++;
    let result: unknown;
    try {
      if (!handler) throw new MethodError(ErrorCodes.MethodNotFound, `this extension version has no method ${step.method}`);
      result = await handler(stepParams);
    } catch (err) {
      outcome.status = "error";
      outcome.error = errorParts(err);
      stopped = { step: i + 1, reason: "error" };
      break;
    }
    outcome.status = "ok";
    outcome.result = result;

    // A dialog: Chrome's handlers return it (the page is blocked); Firefox records it.
    const returned = (result as { dialog?: DialogInfo } | null)?.dialog;
    const seen = deps.currentDialog?.(tabId);
    const dialog = returned ?? (seen && seen !== dialogBefore ? seen : undefined);
    if (dialog) {
      outcome.dialog = dialog;
      // Chrome: the page waits on the dialog, so the effects report can't probe it.
      if (returned && !returned.answered) blockingDialog = returned;
      if (i < batch.steps.length - 1) stopped = { step: i + 1, reason: "dialog", dialog };
      break;
    }

    // A navigation the batch didn't ask for: later steps were meant for the old page.
    const last = i === batch.steps.length - 1;
    if (!last && stopOnNavigation && step.method !== Methods.Navigate && step.method !== Methods.TabSelect) {
      const after = await urlNow(tabId);
      if (before !== undefined && after !== undefined && withoutHash(before) !== withoutHash(after)) {
        stopped = { step: i + 1, reason: "navigation", from: before, to: after };
        break;
      }
    }
  }

  const effects = await finishEffects(fx, blockingDialog && blockingDialog.tabId === startTab ? blockingDialog : undefined);
  return {
    tabId: startTab,
    ran,
    total: batch.steps.length,
    ...(stopped ? { stopped } : {}),
    steps,
    ...(effects ? { effects } : {}),
  };
}
