// Chrome: page work over the DevTools protocol (chrome.debugger). Trusted
// input, the accessibility tree, Page.captureScreenshot, JavaScript dialogs,
// console and network capture.
import { ErrorCodes, Events, MethodError } from "@hermes-browser-control/shared";
import { CdpActivity } from "./cdp-activity.js";
import { DebuggerSessions, DialogInterrupt, type DebuggerApi } from "./debugger.js";
import { DevtoolsCapture } from "./devtools-capture.js";
import { DevtoolsReader } from "./devtools.js";
import type { Driver, DriverContext, DriverEffects } from "./driver.js";
import { DrawingGuard, cdpFrameProbe } from "./drawing.js";
import { InputController } from "./input.js";
import { PageReader } from "./page-reader.js";
import { PageScripts } from "./scripting.js";
import { TabActivity, asDomQuiet, pageQuiet, type SettleWatch } from "./settle.js";
import { pageWaitFor, type PageWaitOutcome, type PageWaitSpec } from "./wait-for.js";

/** How long an action waits for its post-action dialog probe. */
const AFTER_ACTION_PROBE_MS = 1_500;

export interface CdpDriverApi {
  debugger: unknown;
  tabs: {
    get(tabId: number): Promise<{ status?: string; url?: string; active?: boolean; windowId?: number }>;
    update(tabId: number, props: { active: boolean }): Promise<unknown>;
    onUpdated?: { addListener(listener: (tabId: number, change: { status?: string }) => void): void };
  };
  /** For settling in tabs without a debugger session (after navigate or tab_create). */
  scripting?: {
    executeScript(injection: {
      target: { tabId: number };
      func: (quietMs: number, maxMs: number) => unknown;
      args: [number, number];
    }): Promise<Array<{ result?: unknown }>>;
  };
  windows: {
    get(windowId: number): Promise<{ state?: string }>;
    update(windowId: number, info: { focused: boolean; state?: "normal" }): Promise<unknown>;
  };
}

export class CdpDriver implements Driver {
  readonly browser = "chrome" as const;
  readonly inputMode = "trusted" as const;
  readonly unsupported = new Map<string, MethodError>();
  readonly input: InputController;
  readonly reader: PageReader;
  readonly scripts: PageScripts;
  readonly devtools: DevtoolsReader;
  private readonly sessions: DebuggerSessions;
  private readonly activity: CdpActivity;
  private readonly tabActivity: TabActivity | undefined;
  private readonly capture = new DevtoolsCapture();
  private readonly drawing: DrawingGuard;

  constructor(api: CdpDriverApi, ctx: DriverContext) {
    const { tabs, overlay, emit, log } = ctx;
    this.activity = new CdpActivity({
      evaluate: async (tabId, expression) => {
        const reply = await this.sessions.send<{ result?: { value?: unknown } }>(tabId, "Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        return reply?.result?.value;
      },
      dialogOpen: (tabId) => this.sessions.dialog(tabId) !== undefined,
    });
    const scripting = api.scripting;
    if (scripting) {
      this.tabActivity = new TabActivity(async (tabId, quietMs, maxMs) => {
        const [first] = await scripting.executeScript({ target: { tabId }, func: pageQuiet, args: [quietMs, maxMs] });
        return asDomQuiet(first?.result);
      });
      api.tabs.onUpdated?.addListener((tabId, change) => this.tabActivity!.updated(tabId, change));
    }
    this.sessions = new DebuggerSessions(api.debugger as DebuggerApi, {
      log,
      pageEvents: true,
      activityEvents: true,
      onEvent: (tabId, method, params) => this.activity.event(tabId, method, params),
      onMainFrame: (tabId, frameId, loaderId) => this.activity.setMainFrame(tabId, frameId, loaderId),
      // Capture starts with the session. Runtime (console API calls) waits
      // for the first read_console: pages can detect it.
      enableCommands: [{ method: "Network.enable", params: { maxPostDataSize: 20_000 } }, { method: "Log.enable" }],
      onCdpEvent: (tabId, method, params) => this.capture.onEvent(tabId, method, params),
      onDialog: (tabId, info) => {
        if (info) log(`dialog opened in tab ${tabId}: ${info.type}`);
        emit(info ? Events.DialogOpened : Events.DialogClosed, info ?? { tabId });
      },
      onAttached: (tabId) => {
        overlay.add(tabId);
        this.capture.state(tabId);
        void api.tabs.get(tabId).then(
          (tab) => this.capture.setOrigin(tabId, tab.url),
          () => {},
        );
      },
      isLoading: async (tabId) => (await api.tabs.get(tabId)).status === "loading",
      onEnded: (tabId) => {
        if (!ctx.keepsOverlay?.(tabId)) overlay.remove(tabId);
        this.activity.forget(tabId);
        this.capture.forget(tabId);
        this.devtools.forget(tabId);
      },
      onDetached: (tabId, reason) => {
        this.forgetState(tabId);
        if (reason !== "canceled_by_user") return;
        log(`debugging of tab ${tabId} canceled by the user`);
        // Reported as user_took_over until the user presses Resume, instead of debugger_canceled once.
        if (ctx.userTookOver) {
          ctx.userTookOver(tabId);
          this.sessions.clearCanceled(tabId);
        }
      },
    });
    this.reader = new PageReader(tabs, this.sessions);
    this.drawing = new DrawingGuard({ tabs: api.tabs, windows: api.windows }, cdpFrameProbe(this.sessions), { log });
    this.input = new InputController(tabs, this.sessions, {
      refs: this.reader,
      notifyPointer: (tabId, message) => overlay.pointer(tabId, message),
      hideOverlay: (tabId) => overlay.hide(tabId),
      passOverlay: (tabId) => overlay.passthrough(tabId),
      labelSource: (tabId) => this.reader.labelSource(tabId),
      tabView: async (tabId) => {
        const { active, windowId } = await api.tabs.get(tabId);
        const window = windowId === undefined ? undefined : await api.windows.get(windowId).catch(() => undefined);
        return { active, windowState: window?.state };
      },
      ensureDrawing: (tabId, options) => this.drawing.ensure(tabId, options),
    });
    this.scripts = new PageScripts(tabs, this.sessions);
    this.devtools = new DevtoolsReader(tabs, this.sessions, this.capture);
  }

  private forgetState(tabId: number): void {
    this.input.forget(tabId);
    this.reader.forget(tabId);
    this.drawing.forget(tabId);
  }

  readonly effects: DriverEffects = {
    probe: (tabId, options) => this.reader.effectsProbe(tabId, options),
    probeIdOfRef: (tabId, ref) => this.reader.probeIdOfRef(tabId, ref),
    refsFor: (tabId, ids) => this.reader.refsForProbe(tabId, ids),
  };

  isAttached(tabId: number): boolean {
    return this.sessions.isAttached(tabId);
  }

  beforePageWork(tabId: number): Promise<unknown> {
    return this.sessions.ready(tabId);
  }

  watchSettle(tabId: number): SettleWatch | undefined {
    if (this.sessions.isAttached(tabId)) return this.activity.watch(tabId);
    // navigate and tab_create don't attach: watch the DOM through scripting.
    return this.tabActivity?.watch(tabId);
  }

  async prepareWait(tabId: number): Promise<void> {
    // Not ready(): that stops a navigation pending too long, and wait_for may be waiting for it.
    await this.sessions.ensureAttached(tabId);
  }

  async pageWait(tabId: number, spec: PageWaitSpec, ref: string | undefined, maxMs: number): Promise<PageWaitOutcome | "gone"> {
    const fn = pageWaitFor.toString();
    let reply: { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } };
    // The ref is resolved outside the try: stale_ref and invalid_params reach the caller.
    const objectId = ref !== undefined ? await this.reader.refObject(tabId, ref) : undefined;
    try {
      reply = objectId
        ? await this.sessions.send(tabId, "Runtime.callFunctionOn", {
            functionDeclaration: fn,
            objectId,
            arguments: [{ value: spec }, { value: Math.round(maxMs) }],
            awaitPromise: true,
            returnByValue: true,
          })
        : await this.sessions.send(tabId, "Runtime.evaluate", {
            expression: `(${fn}).call(undefined, ${JSON.stringify(spec)}, ${Math.round(maxMs)})`,
            awaitPromise: true,
            returnByValue: true,
          });
    } catch (err) {
      // The document went away under the probe (a navigation): the caller runs it again.
      if (err instanceof MethodError && err.code === ErrorCodes.Internal) return "gone";
      throw err;
    }
    const value = reply?.result?.value;
    if (reply?.exceptionDetails || !value || typeof value !== "object") {
      const why = reply?.exceptionDetails?.exception?.description ?? reply?.exceptionDetails?.text;
      if (why && !/context|destroyed|navigat/i.test(why)) {
        throw new MethodError(ErrorCodes.Internal, `wait_for could not check the page: ${why.split("\n")[0]}`);
      }
      return "gone";
    }
    return value as PageWaitOutcome;
  }

  async afterAction(tabId: number, options: { settled?: boolean } = {}): Promise<void> {
    const open = this.sessions.dialog(tabId);
    if (open) throw new DialogInterrupt(open);
    // Settling already went through the page, so a dialog would have shown.
    if (options.settled || !this.sessions.isAttached(tabId)) return;
    // Catches a dialog the action's handlers opened. Bounded: if the action
    // started a navigation, the probe waits for it to commit.
    const probe = this.sessions.send(tabId, "Runtime.evaluate", { expression: "0" });
    await Promise.race([probe, new Promise((r) => setTimeout(r, AFTER_ACTION_PROBE_MS))]);
  }

  async release(tabId: number): Promise<void> {
    if (!this.sessions.isAttached(tabId)) return;
    this.forgetState(tabId);
    await this.sessions.detach(tabId);
  }

  forget(tabId: number): void {
    this.sessions.forget(tabId);
    this.activity.forget(tabId);
    this.tabActivity?.forget(tabId);
    this.forgetState(tabId);
  }

  async stop(stopped: MethodError): Promise<void> {
    // Nothing reattaches until the agent has been told about the Stop.
    this.sessions.block(stopped);
    await this.sessions.detachAll();
  }

  stopReported(): void {
    this.sessions.unblock();
  }
}
