// chrome.debugger sessions, one per tab, attached on first use. Only tabs the
// caller has already checked are in the Hermes group get here; a tab that
// leaves the group, or closes, is detached.
//
// When the user clicks Cancel on Chrome's "is debugging this browser" banner,
// Chrome detaches with reason "canceled_by_user". We don't reattach behind
// their back: the next command for that tab fails with debugger_canceled, and
// only a later call (the agent retrying on purpose) attaches again.
//
// JavaScript dialogs: with Page events on, Page.javascriptDialogOpening marks
// the tab's dialog as open. A command that is running when a dialog opens
// (a click whose handler calls alert(), say) would only return once the
// dialog is gone, so it fails at once with DialogInterrupt instead; every
// later command on the tab fails with dialog_open until the dialog is handled.
import { ErrorCodes, MethodError, type DialogInfo, type DialogType } from "@hermes-browser-control/shared";

export const CDP_VERSION = "1.3";

export interface DebuggeeLike {
  tabId?: number;
}

interface EventLike<F> {
  addListener(cb: F): void;
  removeListener(cb: F): void;
}

export type DetachListener = (source: DebuggeeLike, reason: string) => void;
export type EventListener = (source: DebuggeeLike, method: string, params?: object) => void;

export interface DebuggerApi {
  attach(target: DebuggeeLike, requiredVersion: string): Promise<void>;
  detach(target: DebuggeeLike): Promise<void>;
  sendCommand(target: DebuggeeLike, method: string, params?: object): Promise<unknown>;
  onDetach: EventLike<DetachListener>;
  /** CDP events; without it no dialogs are tracked. */
  onEvent?: EventLike<EventListener>;
}

export interface DebuggerSessionsOptions {
  /** Called when a session ends for a reason other than our own detach. */
  onDetached?: (tabId: number, reason: string) => void;
  /** A session started. */
  onAttached?: (tabId: number) => void;
  /** A session ended, for any reason (including our own detach). */
  onEnded?: (tabId: number) => void;
  log?: (...args: unknown[]) => void;
  /** Send Page.enable after attaching, so dialog events arrive. */
  pageEvents?: boolean;
  /** A dialog opened (info) or closed (null) in a tab. */
  onDialog?: (tabId: number, info: DialogInfo | null) => void;
  /**
   * Also enable Network events and Page lifecycle events after attaching
   * (for settling after actions), and report the main frame from
   * Page.getFrameTree to onMainFrame.
   */
  activityEvents?: boolean;
  /** Every CDP event of an attached tab. */
  onEvent?: (tabId: number, method: string, params: Record<string, unknown>) => void;
  /** The main frame of a tab, once known after attaching. */
  onMainFrame?: (tabId: number, frameId: string, loaderId?: string) => void;
  /** Every CDP event from an attached tab (console and network capture). */
  onCdpEvent?: (tabId: number, method: string, params: unknown) => void;
  /** More commands to send after attaching, e.g. Network.enable; like Page.enable, not waited for long. */
  enableCommands?: Array<{ method: string; params?: object }>;
  /** Whether the tab is loading (chrome.tabs status); ready() only stops a navigation when it is. */
  isLoading?: (tabId: number) => Promise<boolean>;
  /** How long ready() waits for the page before stopping a pending navigation. Default 8 s. */
  readyWaitMs?: number;
  /** How long ready() then waits once more. Default 5 s. */
  readyRetryMs?: number;
}

export const READY_WAIT_MS = 8_000;
export const READY_RETRY_MS = 5_000;
const PAGE_ENABLE_WAIT_MS = 1_000;

/** Resolves true if `p` settles (either way) within `ms`. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms))),
  ]).finally(() => clearTimeout(timer));
}

/** The method that handles a dialog: the one command allowed while it is open. */
export const HANDLE_DIALOG_METHOD = "Page.handleJavaScriptDialog";

export function describeDialog(d: DialogInfo): string {
  return `a JavaScript ${d.type}${d.message ? ` ("${d.message.length > 200 ? `${d.message.slice(0, 200)}…` : d.message}")` : ""}`;
}

/**
 * A dialog opened while a command ran: the page is blocked until it is
 * handled. Thrown by DebuggerSessions.send; the action took effect up to
 * that point.
 */
export class DialogInterrupt extends MethodError {
  constructor(readonly dialog: DialogInfo) {
    super(
      ErrorCodes.DialogOpen,
      `${describeDialog(dialog)} opened in tab ${dialog.tabId}`,
      dialog,
      {
        next: "Accept or dismiss it with the dialog tool; don't repeat the action, it already ran.",
        effect: "partial",
      },
    );
    this.name = "DialogInterrupt";
  }
}

function dialogOpenError(d: DialogInfo): MethodError {
  return new MethodError(
    ErrorCodes.DialogOpen,
    `${describeDialog(d)} is open in tab ${d.tabId} and blocks the page`,
    d,
  );
}

const DIALOG_TYPES = new Set<DialogType>(["alert", "confirm", "prompt", "beforeunload"]);

export class DebuggerSessions {
  private readonly attached = new Set<number>();
  /** When each session was attached (ms since epoch). */
  private readonly attachedAt = new Map<number, number>();
  /** Tabs whose attach brought up Chrome's debugging banner. */
  private readonly bannerShownBy = new Set<number>();
  /** Sessions with focus emulation on. */
  private readonly focusEmulated = new Set<number>();
  private readonly attaching = new Map<number, Promise<void>>();
  /** Tabs whose session the user canceled, not yet reported to the agent. */
  private readonly canceled = new Set<number>();
  /** Tabs we are detaching ourselves, so onDetach doesn't treat it as external. */
  private readonly detaching = new Set<number>();
  /** While set, attaching fails with this error (the user pressed Stop). */
  private blocked: MethodError | null = null;

  private readonly onDetach: DetachListener = (source, reason) => {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const was = this.attached.delete(tabId);
    this.bannerShownBy.delete(tabId);
    this.focusEmulated.delete(tabId);
    this.clearDialog(tabId);
    if (this.detaching.has(tabId)) return;
    if (reason === "canceled_by_user") this.canceled.add(tabId);
    // onDetached first: it may decide the tab keeps its control bar (user takeover).
    this.options.onDetached?.(tabId, reason);
    if (was) this.options.onEnded?.(tabId);
  };

  /** Open JavaScript dialogs per tab. */
  private readonly dialogs = new Map<number, DialogInfo>();
  /** Commands in flight per tab, failed with DialogInterrupt when a dialog opens. */
  private readonly inFlight = new Map<number, Set<(d: DialogInfo) => void>>();

  private readonly onEvent: EventListener = (source, method, params) => {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const p = (params ?? {}) as { type?: string; message?: string; url?: string; defaultPrompt?: string };
    if (method === "Page.javascriptDialogOpening") {
      const type = DIALOG_TYPES.has(p.type as DialogType) ? (p.type as DialogType) : "alert";
      const info: DialogInfo = { tabId, type, message: p.message ?? "", url: p.url ?? "" };
      if (type === "prompt") info.defaultPrompt = p.defaultPrompt ?? "";
      this.dialogs.set(tabId, info);
      for (const interrupt of this.inFlight.get(tabId) ?? []) interrupt(info);
      this.options.onDialog?.(tabId, info);
    } else if (method === "Page.javascriptDialogClosed") {
      this.clearDialog(tabId);
    }
    if (this.attached.has(tabId) || this.attaching.has(tabId)) {
      this.options.onEvent?.(tabId, method, (params ?? {}) as Record<string, unknown>);
    }
    this.options.onCdpEvent?.(tabId, method, params);
  };

  constructor(
    private readonly api: DebuggerApi,
    private readonly options: DebuggerSessionsOptions = {},
  ) {
    api.onDetach.addListener(this.onDetach);
    api.onEvent?.addListener(this.onEvent);
  }

  /** The dialog open in this tab, if any. */
  dialog(tabId: number): DialogInfo | undefined {
    return this.dialogs.get(tabId);
  }

  /** The dialog was handled (its closed event may come later). */
  dialogHandled(tabId: number): void {
    this.clearDialog(tabId);
  }

  private clearDialog(tabId: number): void {
    if (this.dialogs.delete(tabId)) this.options.onDialog?.(tabId, null);
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  attachedTabs(): number[] {
    return [...this.attached];
  }

  /**
   * The user's Cancel was reported another way (user_took_over): don't also
   * fail the next call with debugger_canceled.
   */
  clearCanceled(tabId: number): void {
    this.canceled.delete(tabId);
  }

  /** Refuse to attach (throwing `error`) until unblock(); sessions already attached stay. */
  block(error: MethodError): void {
    this.blocked = error;
  }

  unblock(): void {
    this.blocked = null;
  }

  /** Milliseconds since this tab's session was attached (Infinity if unknown). */
  attachedFor(tabId: number): number {
    const at = this.attachedAt.get(tabId);
    return at === undefined ? Number.POSITIVE_INFINITY : Date.now() - at;
  }

  /**
   * Whether attaching this tab's session made Chrome show its "started
   * debugging this browser" banner (no other session was attached then).
   * The banner resizes the viewport a moment after attaching.
   */
  showedBanner(tabId: number): boolean {
    return this.bannerShownBy.has(tabId);
  }

  /** Attach to the tab unless already attached. */
  async ensureAttached(tabId: number): Promise<void> {
    if (this.canceled.has(tabId)) {
      this.canceled.delete(tabId);
      throw new MethodError(
        ErrorCodes.DebuggerCanceled,
        `the user canceled debugging of tab ${tabId} (Cancel on Chrome's debugging banner), so Hermes stopped ` +
          "controlling it",
        undefined,
        { next: "Ask the user whether Hermes may continue in this tab; the next call reattaches." },
      );
    }
    if (this.attached.has(tabId)) return;
    if (this.blocked) throw this.blocked;
    const pending = this.attaching.get(tabId);
    if (pending) return pending;
    const attach = this.api
      .attach({ tabId }, CDP_VERSION)
      .then(async () => {
        // No other session: attaching makes Chrome show its debugging banner.
        const alone = this.attached.size === 0;
        await this.prepareSession(tabId);
        this.attached.add(tabId);
        this.attachedAt.set(tabId, Date.now());
        if (alone) this.bannerShownBy.add(tabId);
        else this.bannerShownBy.delete(tabId);
        this.options.onAttached?.(tabId);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        // Already attached by us (e.g. the worker restarted and lost its state).
        if (/already attached/i.test(message) && !/another/i.test(message)) {
          void this.prepareSession(tabId);
          this.attached.add(tabId);
          this.options.onAttached?.(tabId);
          return;
        }
        throw new MethodError(ErrorCodes.DebuggerUnavailable, `cannot attach the debugger to tab ${tabId}: ${message}`);
      })
      .finally(() => this.attaching.delete(tabId));
    this.attaching.set(tabId, attach);
    return attach;
  }

  private async prepareSession(tabId: number): Promise<void> {
    const extra = this.options.enableCommands ?? [];
    if (!this.options.pageEvents && extra.length === 0) return;
    const target = { tabId };
    const pending: Promise<unknown>[] = [];
    if (this.options.pageEvents) {
      pending.push(
        this.api.sendCommand(target, "Page.enable").catch((err) => {
          this.options.log?.("Page.enable failed; dialogs won't be tracked", tabId, err);
        }),
      );
    }
    for (const { method, params } of extra) {
      pending.push(
        this.api.sendCommand(target, method, params).catch((err) => {
          this.options.log?.(`${method} failed; its events won't arrive`, tabId, err);
        }),
      );
    }
    if (this.options.activityEvents) {
      // Same session, so these run after Page.enable; none holds the attach.
      this.api.sendCommand(target, "Page.setLifecycleEventsEnabled", { enabled: true }).catch(() => {});
      if (!extra.some((c) => c.method === "Network.enable")) {
        this.api.sendCommand(target, "Network.enable").catch((err) => {
          this.options.log?.("Network.enable failed; settling won't see requests", tabId, err);
        });
      }
      this.api
        .sendCommand(target, "Page.getFrameTree")
        .then((tree) => {
          const frame = (tree as { frameTree?: { frame?: { id?: string; loaderId?: string } } })?.frameTree?.frame;
          if (frame?.id) this.options.onMainFrame?.(tabId, frame.id, frame.loaderId);
        })
        .catch(() => {});
    }
    const enable = Promise.all(pending);
    // Page.enable and Network.enable are renderer-side, so they wait for a
    // pending navigation to commit; don't hold the attach for them (they take
    // effect when they land).
    await settlesWithin(enable, PAGE_ENABLE_WAIT_MS);
  }

  /**
   * Make the tab behave as focused for the rest of this session (focus
   * events, :focus styles, document.hasFocus()), so input reaches a tab the
   * user isn't looking at the way it would a focused one. Chrome turns it
   * off on detach.
   *
   * Sent before the first input, not on attach: it also makes a background
   * page report itself visible, and the first capture of a hidden tab with
   * it on took ~2.4 s instead of ~0.7 s in Chrome 143 (measured).
   */
  async emulateFocus(tabId: number): Promise<void> {
    if (this.focusEmulated.has(tabId)) return;
    await this.send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch((err: unknown) => {
      if (err instanceof DialogInterrupt || (err instanceof MethodError && err.code !== ErrorCodes.Internal)) throw err;
      this.options.log?.("focus emulation failed", tabId, err);
    });
    // Only once the session is up; a detach in between clears it again.
    if (this.attached.has(tabId)) this.focusEmulated.add(tabId);
  }

  /**
   * Send a CDP command, attaching first if needed. Fails with dialog_open
   * while a dialog is open (except the command that handles it), and with
   * DialogInterrupt if one opens before the command returns.
   */
  async send<T = unknown>(tabId: number, method: string, params?: object): Promise<T> {
    await this.ensureAttached(tabId);
    const open = this.dialogs.get(tabId);
    if (open && method !== HANDLE_DIALOG_METHOD) throw dialogOpenError(open);
    let interrupt!: (d: DialogInfo) => void;
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = (d) => reject(new DialogInterrupt(d));
    });
    let waiting = this.inFlight.get(tabId);
    if (!waiting) this.inFlight.set(tabId, (waiting = new Set()));
    if (method !== HANDLE_DIALOG_METHOD) waiting.add(interrupt);
    const command = this.api.sendCommand({ tabId }, method, params);
    // The command still settles after an interrupt (once the dialog closes).
    command.catch(() => {});
    try {
      return (await Promise.race([command, interrupted])) as T;
    } catch (err) {
      if (err instanceof DialogInterrupt) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (!this.attached.has(tabId)) {
        // Detached mid-command (tab closed, user canceled).
        if (this.canceled.has(tabId)) return this.send(tabId, method, params);
        throw new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} went away during ${method}: ${message}`);
      }
      throw new MethodError(ErrorCodes.Internal, `${method} failed: ${message}`);
    } finally {
      waiting.delete(interrupt);
      if (waiting.size === 0 && this.inFlight.get(tabId) === waiting) this.inFlight.delete(tabId);
    }
  }

  /**
   * Wait until the page's renderer answers, so commands that need it don't
   * hang. While a navigation is pending (sent, not yet committed) Chrome holds
   * every renderer-side command (Runtime.evaluate, Page.getLayoutMetrics,
   * Accessibility.*, DOM.*) until it commits, which for a server that never
   * answers is forever. Browser-side ones (Page.captureScreenshot, Input.*,
   * Page.stopLoading) still run. So: probe with a trivial evaluate; if it
   * hasn't answered after readyWaitMs and the tab is loading, stop the
   * navigation (the tab stays on the page it shows) and wait once more.
   * Resolves with whether it had to stop a navigation.
   */
  async ready(tabId: number): Promise<{ stoppedLoading: boolean }> {
    const probe = this.send(tabId, "Runtime.evaluate", { expression: "0", returnByValue: true });
    probe.catch(() => {});
    if (await settlesWithin(probe, this.options.readyWaitMs ?? READY_WAIT_MS)) {
      await probe;
      return { stoppedLoading: false };
    }
    const loading = (await this.options.isLoading?.(tabId).catch(() => true)) ?? true;
    if (loading) {
      this.options.log?.(`tab ${tabId}: navigation pending too long, stopping it`);
      await this.send(tabId, "Page.stopLoading");
      if (await settlesWithin(probe, this.options.readyRetryMs ?? READY_RETRY_MS)) {
        await probe;
        return { stoppedLoading: true };
      }
    }
    throw new MethodError(
      ErrorCodes.PageUnresponsive,
      loading
        ? `the page in tab ${tabId} doesn't respond, even after stopping its pending navigation`
        : `the page in tab ${tabId} doesn't respond (a script may be stuck)`,
    );
  }

  /** Detach if attached. Never throws. */
  async detach(tabId: number): Promise<void> {
    this.canceled.delete(tabId);
    if (!this.attached.has(tabId)) return;
    this.attached.delete(tabId);
    this.bannerShownBy.delete(tabId);
    this.focusEmulated.delete(tabId);
    this.clearDialog(tabId);
    this.detaching.add(tabId);
    try {
      await this.api.detach({ tabId });
    } catch (err) {
      this.options.log?.("detach failed", tabId, err);
    } finally {
      this.detaching.delete(tabId);
      this.options.onEnded?.(tabId);
    }
  }

  /** Detach from every tab. Never throws. */
  async detachAll(): Promise<void> {
    await Promise.all(this.attachedTabs().map((tabId) => this.detach(tabId)));
  }

  /** The tab closed: Chrome detaches by itself; forget it. */
  forget(tabId: number): void {
    if (this.attached.delete(tabId)) this.options.onEnded?.(tabId);
    this.bannerShownBy.delete(tabId);
    this.focusEmulated.delete(tabId);
    this.canceled.delete(tabId);
    this.clearDialog(tabId);
  }

  dispose(): void {
    this.api.onDetach.removeListener(this.onDetach);
    this.api.onEvent?.removeListener(this.onEvent);
  }
}
