// Chrome: page work over the DevTools protocol (chrome.debugger). Trusted
// input, the accessibility tree, Page.captureScreenshot, JavaScript dialogs.
import { Events, type MethodError } from "@hermes-browser-control/shared";
import { CdpActivity } from "./cdp-activity.js";
import { DebuggerSessions, DialogInterrupt, type DebuggerApi } from "./debugger.js";
import type { Driver, DriverContext, DriverEffects } from "./driver.js";
import { InputController } from "./input.js";
import { PageReader } from "./page-reader.js";
import { PageScripts } from "./scripting.js";
import { TabActivity, asDomQuiet, pageQuiet, type SettleWatch } from "./settle.js";

/** How long an action waits for its post-action dialog probe. */
const AFTER_ACTION_PROBE_MS = 1_500;

export interface CdpDriverApi {
  debugger: unknown;
  tabs: {
    get(tabId: number): Promise<{ status?: string }>;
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
}

export class CdpDriver implements Driver {
  readonly browser = "chrome" as const;
  readonly inputMode = "trusted" as const;
  readonly unsupported = new Map<string, MethodError>();
  readonly input: InputController;
  readonly reader: PageReader;
  readonly scripts: PageScripts;
  private readonly sessions: DebuggerSessions;
  private readonly activity: CdpActivity;
  private readonly tabActivity: TabActivity | undefined;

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
      onDialog: (tabId, info) => {
        if (info) log(`dialog opened in tab ${tabId}: ${info.type}`);
        emit(info ? Events.DialogOpened : Events.DialogClosed, info ?? { tabId });
      },
      onAttached: (tabId) => overlay.add(tabId),
      isLoading: async (tabId) => (await api.tabs.get(tabId)).status === "loading",
      onEnded: (tabId) => {
        overlay.remove(tabId);
        this.activity.forget(tabId);
      },
      onDetached: (tabId, reason) => {
        this.forgetState(tabId);
        if (reason === "canceled_by_user") log(`debugging of tab ${tabId} canceled by the user`);
      },
    });
    this.reader = new PageReader(tabs, this.sessions);
    this.input = new InputController(tabs, this.sessions, {
      refs: this.reader,
      notifyPointer: (tabId, message) => overlay.pointer(tabId, message),
      hideOverlay: (tabId) => overlay.hide(tabId),
      passOverlay: (tabId) => overlay.passthrough(tabId),
    });
    this.scripts = new PageScripts(tabs, this.sessions);
  }

  private forgetState(tabId: number): void {
    this.input.forget(tabId);
    this.reader.forget(tabId);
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
