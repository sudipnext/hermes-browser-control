// The js tool (Runtime.evaluate: read mode in an isolated world, write mode in
// the page's world) and the dialog tool (Page.handleJavaScriptDialog).
import {
  DEFAULT_JS_TIMEOUT_MS,
  DEFAULT_READ_MAX_CHARS,
  ErrorCodes,
  MAX_JS_TIMEOUT_MS,
  MAX_READ_MAX_CHARS,
  JS_MODES,
  MethodError,
  type DialogParams,
  type JsMode,
  type DialogResult,
  type EvaluateParams,
  type EvaluateResult,
} from "@hermes-browser-control/shared";
import { HANDLE_DIALOG_METHOD, type DebuggerSessions } from "./debugger.js";
import type { TabResolver } from "./input.js";
import { guardBeginExpression, guardEndExpression, jsTag, type JsGuardReport } from "./js-guard.js";

const MAX_CODE_LENGTH = 100_000;
const OBJECT_GROUP = "hermes-js";
/** The isolated world read-mode code runs in (one per frame, reused until it navigates). */
const READ_WORLD = "hermes-js-read";
/** A guarded call lets go on its own this long after its timeout (its end never came). */
const GUARD_GRACE_MS = 5_000;

/** Where a realm's guard controller lives: random per extension run, so a page can't plant one first. */
export const JS_GUARD_KEY = `__hermesJsGuard_${Math.random().toString(36).slice(2, 10)}`;

let callSeq = 0;
/** An id for one js call; tags its code (//# sourceURL) so the guard knows it. */
export function nextJsCallId(): string {
  callSeq = (callSeq + 1) % 1_000_000;
  return `${Date.now().toString(36)}${callSeq.toString(36)}`;
}

interface RemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
  objectId?: string;
  unserializableValue?: string;
  description?: string;
}

interface EvaluateResponse {
  result: RemoteObject;
  exceptionDetails?: { text?: string; exception?: RemoteObject };
}

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

/** The value as text: JSON when it has a JSON form, else Chrome's description. */
function render(result: RemoteObject): string {
  if (result.type === "undefined") return "undefined";
  if (result.unserializableValue !== undefined) return result.unserializableValue;
  if (result.type === "function" || result.subtype === "node" || result.subtype === "error") {
    return result.description ?? result.type;
  }
  if ("value" in result) {
    try {
      const json = JSON.stringify(result.value);
      if (json !== undefined) return json;
    } catch {
      // Fall through to the description.
    }
  }
  return result.description ?? String(result.value);
}

export interface EvaluateOptions {
  code: string;
  timeoutMs: number;
  maxChars: number;
  awaitPromise: boolean;
  mode: JsMode;
}

/** Validate js tool params (shared by Chrome and Firefox). */
export function parseEvaluateParams(p: EvaluateParams): EvaluateOptions {
  if (typeof p.code !== "string" || p.code.trim() === "") throw invalid("code must be a non-empty string");
  if (p.code.length > MAX_CODE_LENGTH) throw invalid(`code is longer than ${MAX_CODE_LENGTH} characters`);
  const timeoutMs = p.timeoutMs ?? DEFAULT_JS_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_JS_TIMEOUT_MS) {
    throw invalid(`timeoutMs must be an integer from 1 to ${MAX_JS_TIMEOUT_MS}`);
  }
  const maxChars = p.maxChars ?? DEFAULT_READ_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > MAX_READ_MAX_CHARS) {
    throw invalid(`maxChars must be an integer from 100 to ${MAX_READ_MAX_CHARS}`);
  }
  const mode = p.mode ?? "read";
  if (!JS_MODES.includes(mode)) throw invalid('mode must be "read" or "write"');
  return { code: p.code, timeoutMs, maxChars, awaitPromise: p.awaitPromise ?? true, mode };
}

/** The js tool result for a rendered value. */
export function evaluateResult(
  tabId: number,
  type: string,
  output: string,
  maxChars: number,
  mode: JsMode = "read",
  report?: JsGuardReport | null,
): EvaluateResult {
  const truncated = output.length > maxChars;
  const hint = mode === "write" ? writeHint(report) : undefined;
  return {
    tabId,
    type,
    output: truncated ? `${output.slice(0, maxChars)}… (truncated at ${maxChars} of ${output.length} chars)` : output,
    truncated,
    mode,
    ...(hint ? { hint } : {}),
  };
}

const ACTION_TOOLS: Record<string, string> = {
  click: "click",
  type: "type or form_input",
  submit: "click (on the submit button)",
  focus: "click",
  navigate: "navigate",
  scroll: "scroll",
};

/** Write mode: name the tools for what the code did by hand (clicks, typing, navigation), if any. */
export function writeHint(report: JsGuardReport | null | undefined): string | undefined {
  const did = (report?.acted ?? []).filter((kind) => kind in ACTION_TOOLS);
  if (did.length === 0) return undefined;
  const tools = [...new Set(did.map((kind) => ACTION_TOOLS[kind]!))];
  return (
    `The script did page actions by hand (${did.join(", ")}). Next time use ${tools.join(", ")} ` +
    "with a target or ref: they wait for the page to settle and report what changed."
  );
}

/** The js_read_only error for what read mode refused, or undefined if nothing was. */
export function readOnlyRefusal(report: JsGuardReport | null | undefined): MethodError | undefined {
  if (!report || report.blocked.length === 0) return undefined;
  const list = report.blocked.slice(0, 5).join(", ") + (report.blocked.length > 5 ? ", ..." : "");
  if (report.uncancelled) {
    return new MethodError(
      ErrorCodes.JsReadOnly,
      `js is read-only by default: the script tried ${list}, but ${report.uncancelled} had already started and could not be stopped`,
      undefined,
      { effect: "partial" },
    );
  }
  return new MethodError(ErrorCodes.JsReadOnly, `js is read-only by default: the script tried ${list} and was stopped there`);
}

/** A script_error for an exception's description. */
export function scriptThrew(description: string): MethodError {
  return new MethodError(ErrorCodes.ScriptError, `the script threw: ${description.slice(0, 2_000)}`);
}

export class PageScripts {
  constructor(
    private readonly tabs: TabResolver,
    private readonly sessions: DebuggerSessions,
  ) {}

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  async evaluate(params: unknown): Promise<EvaluateResult> {
    const p = (params ?? {}) as EvaluateParams;
    const { code, timeoutMs, maxChars, awaitPromise, mode } = parseEvaluateParams(p);
    const tabId = await this.tabId(p);
    const id = nextJsCallId();
    // Read mode: an isolated world whose own DOM prototypes refuse changes,
    // so the page's scripts never see the guard. Write mode: the page's world,
    // with the same patches only noting what the code did.
    const contextId = mode === "read" ? await this.readWorld(tabId) : undefined;
    const guarded = await this.beginGuard(tabId, id, mode, timeoutMs, contextId);
    if (mode === "read" && !guarded) {
      throw new MethodError(ErrorCodes.ScriptError, `could not set up read-only js in tab ${tabId}; nothing ran`, undefined, {
        next: 'Use read_page, find or get_text; pass mode: "write" only if you must',
        effect: "none",
      });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new MethodError(ErrorCodes.ScriptError, `the script did not finish within ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    let response: EvaluateResponse | undefined;
    let failure: unknown;
    try {
      response = await Promise.race([this.run(tabId, code + jsTag(id), awaitPromise, timeoutMs, mode, contextId), timedOut]);
    } catch (err) {
      failure = err;
    } finally {
      clearTimeout(timer);
      void this.sessions.send(tabId, "Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => {});
    }
    const report = guarded ? await this.endGuard(tabId, id, contextId) : undefined;
    const refused = readOnlyRefusal(report);
    if (refused) throw refused;
    if (failure !== undefined || !response) throw failure;
    if (response.exceptionDetails) {
      const ex = response.exceptionDetails;
      const description = ex.exception?.description ?? ex.exception?.value ?? ex.text ?? "the script threw";
      throw scriptThrew(String(description));
    }
    return evaluateResult(tabId, response.result.type, render(response.result), maxChars, mode, report);
  }

  /** The read-mode isolated world of the tab's main frame (created on first use, then the same one). */
  private async readWorld(tabId: number): Promise<number> {
    const tree = await this.sessions.send<{ frameTree?: { frame?: { id?: string } } }>(tabId, "Page.getFrameTree");
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) throw new MethodError(ErrorCodes.Internal, `tab ${tabId} has no main frame to run js in`);
    const world = await this.sessions.send<{ executionContextId?: number }>(tabId, "Page.createIsolatedWorld", {
      frameId,
      worldName: READ_WORLD,
    });
    if (typeof world?.executionContextId !== "number") {
      throw new MethodError(ErrorCodes.Internal, `could not create the read-only js world in tab ${tabId}`);
    }
    return world.executionContextId;
  }

  /** Install the guard in the call's world and start the call; false if that failed. */
  private async beginGuard(tabId: number, id: string, mode: JsMode, timeoutMs: number, contextId?: number): Promise<boolean> {
    try {
      const reply = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.evaluate", {
        expression: guardBeginExpression(JS_GUARD_KEY, mode === "read", id, mode, timeoutMs + GUARD_GRACE_MS),
        returnByValue: true,
        ...(contextId !== undefined ? { contextId } : {}),
      });
      return !reply.exceptionDetails && reply.result?.value === true;
    } catch (err) {
      if (mode === "read") throw err;
      return false;
    }
  }

  /** End the call: what read mode refused or write mode saw (undefined if the world is gone). */
  private async endGuard(tabId: number, id: string, contextId?: number): Promise<JsGuardReport | undefined> {
    try {
      const reply = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.evaluate", {
        expression: guardEndExpression(JS_GUARD_KEY, id),
        returnByValue: true,
        ...(contextId !== undefined ? { contextId } : {}),
      });
      const value = reply.exceptionDetails ? undefined : (reply.result?.value as JsGuardReport | null | undefined);
      return value ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Evaluate in REPL mode (top-level await, let/const redeclaration), which
   * hands back a returned promise unawaited; await it here, then fetch the
   * value as JSON.
   */
  private async run(
    tabId: number,
    code: string,
    awaitPromise: boolean,
    timeoutMs: number,
    mode: JsMode,
    contextId?: number,
  ): Promise<EvaluateResponse> {
    let response = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.evaluate", {
      expression: code,
      objectGroup: OBJECT_GROUP,
      replMode: true,
      awaitPromise: true,
      // Ends synchronous runaway code (loops); the caller's race covers promises.
      timeout: timeoutMs,
      // Read mode needs no user activation (and shouldn't open popups).
      userGesture: mode === "write",
      ...(contextId !== undefined ? { contextId } : {}),
    });
    if (response.exceptionDetails) return response;
    let result = response.result;
    if (awaitPromise && result.subtype === "promise" && result.objectId) {
      response = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.awaitPromise", {
        promiseObjectId: result.objectId,
      });
      if (response.exceptionDetails) return response;
      result = response.result;
    }
    if (!result.objectId || result.type === "function" || result.subtype === "node" || result.subtype === "error") {
      return { result };
    }
    try {
      const byValue = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.callFunctionOn", {
        objectId: result.objectId,
        functionDeclaration: "function () { return this; }",
        returnByValue: true,
      });
      if (!byValue.exceptionDetails) return { result: { ...byValue.result, type: result.type } };
    } catch (err) {
      // Not serialisable (cycles, too deep): fall back to the description.
      if (!(err instanceof MethodError) || err.code !== ErrorCodes.Internal) throw err;
    }
    return { result: { type: result.type, subtype: result.subtype, description: result.description } };
  }

  async dialog(params: unknown): Promise<DialogResult> {
    const p = (params ?? {}) as DialogParams;
    if (p.action !== "accept" && p.action !== "dismiss") throw invalid('action must be "accept" or "dismiss"');
    if (p.text !== undefined && typeof p.text !== "string") throw invalid("text must be a string");
    const tabId = await this.tabId(p);
    const open = this.sessions.dialog(tabId);
    if (!open) throw invalid(`no JavaScript dialog is open in tab ${tabId}`);
    if (p.text !== undefined && open.type !== "prompt") throw invalid(`text only applies to a prompt(), not an ${open.type}`);
    const command: Record<string, unknown> = { accept: p.action === "accept" };
    if (p.text !== undefined && p.action === "accept") command.promptText = p.text;
    await this.sessions.send(tabId, HANDLE_DIALOG_METHOD, command);
    this.sessions.dialogHandled(tabId);
    return { tabId, action: p.action, handled: open };
  }
}
