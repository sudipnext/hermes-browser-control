// User takeover and request_user.
//
// Takeover: the user takes a Hermes tab over from the agent. Three ways in:
//   - Take over in the tab's control bar;
//   - Cancel on Chrome's "is debugging this browser" banner (the debugger
//     detaches with reason canceled_by_user);
//   - their own trusted click or key press in the page while the agent is
//     working (a request ran in the last few seconds), outside the agent's
//     own actions on that tab and while no request_user is waiting.
// Page work on a taken-over tab fails with user_took_over until the user
// presses Resume in the control bar (or Done on a request_user prompt).
//
// UserRequests: request_user shows a reason in the control bar with Done and
// Cancel. A call waits at most USER_WAIT_SLICE_MS and then reports "waiting";
// wait_user keeps waiting. The final answer (done, cancelled, timeout) is
// kept until a call has reported it.
import {
  DEFAULT_USER_REQUEST_TIMEOUT_SEC,
  ErrorCodes,
  MAX_USER_REQUEST_TIMEOUT_SEC,
  MethodError,
  USER_WAIT_SLICE_MS,
  type UserRequestStatus,
} from "@hermes-browser-control/shared";

export type TakeoverSource = "control_bar" | "debugger_canceled" | "user_input";

/** After an agent action ends, page events this close to it are still taken as the agent's. */
export const ACTION_GRACE_MS = 750;

export interface TakeoverOptions {
  /** The agent is working: a request is running or ran moments ago. */
  agentActive: () => boolean;
  /** A request_user prompt is up (the user is expected to act): input is not a takeover. */
  expectingUser?: () => boolean;
  /** A tab was taken over or handed back. */
  onChange?: (tabId: number, takenOver: boolean) => void;
  now?: () => number;
  actionGraceMs?: number;
}

export class Takeover {
  private readonly taken = new Map<number, TakeoverSource>();
  /** Agent actions in flight per tab. */
  private readonly acting = new Map<number, number>();
  /** When the agent's last action on each tab ended. */
  private readonly lastActionEnd = new Map<number, number>();
  private readonly now: () => number;
  private readonly graceMs: number;

  constructor(private readonly options: TakeoverOptions) {
    this.now = options.now ?? Date.now;
    this.graceMs = options.actionGraceMs ?? ACTION_GRACE_MS;
  }

  isTakenOver(tabId: number): boolean {
    return this.taken.has(tabId);
  }

  source(tabId: number): TakeoverSource | undefined {
    return this.taken.get(tabId);
  }

  takenOverTabs(): number[] {
    return [...this.taken.keys()];
  }

  /** The user takes the tab over. False if they already had it. */
  take(tabId: number, source: TakeoverSource): boolean {
    if (this.taken.has(tabId)) return false;
    this.taken.set(tabId, source);
    this.options.onChange?.(tabId, true);
    return true;
  }

  /** The user hands the tab back (Resume). False if it wasn't taken over. */
  handBack(tabId: number): boolean {
    if (!this.taken.delete(tabId)) return false;
    this.options.onChange?.(tabId, false);
    return true;
  }

  actionStarted(tabId: number): void {
    this.acting.set(tabId, (this.acting.get(tabId) ?? 0) + 1);
  }

  actionEnded(tabId: number): void {
    const n = (this.acting.get(tabId) ?? 1) - 1;
    if (n > 0) this.acting.set(tabId, n);
    else this.acting.delete(tabId);
    this.lastActionEnd.set(tabId, this.now());
  }

  /**
   * The user pressed a key or pointer button in the page at `at` (ms since
   * the epoch). Returns true if that took the tab over.
   */
  userInput(tabId: number, at: number): boolean {
    if (this.taken.has(tabId)) return false;
    if (this.options.expectingUser?.()) return false;
    if (!this.options.agentActive()) return false;
    // The agent's own (trusted) input lands in the page as well.
    if ((this.acting.get(tabId) ?? 0) > 0) return false;
    const end = this.lastActionEnd.get(tabId);
    if (end !== undefined && at <= end + this.graceMs) return false;
    return this.take(tabId, "user_input");
  }

  /** Throws user_took_over if the user has this tab. */
  assertAgent(tabId: number): void {
    const source = this.taken.get(tabId);
    if (source === undefined) return;
    const how =
      source === "control_bar"
        ? "pressed Take over in the Hermes control bar"
        : source === "debugger_canceled"
          ? "pressed Cancel on Chrome's debugging banner"
          : "clicked or typed in the page while Hermes was working";
    throw new MethodError(
      ErrorCodes.UserTookOver,
      `the user took over tab ${tabId} (they ${how}), so Hermes no longer acts in it`,
      { tabId, source },
    );
  }

  /** The tab closed. */
  forget(tabId: number): void {
    this.acting.delete(tabId);
    this.lastActionEnd.delete(tabId);
    if (this.taken.delete(tabId)) this.options.onChange?.(tabId, false);
  }

  /** Stop: every tab goes back to normal (Stop is reported on its own). */
  clear(): void {
    for (const tabId of [...this.taken.keys()]) this.handBack(tabId);
  }
}

// --- request_user -------------------------------------------------------------------

interface Entry {
  id: string;
  tabId: number;
  reason: string;
  deadline: number;
  status: UserRequestStatus;
  timer: ReturnType<typeof setTimeout>;
  wake: Set<() => void>;
}

export interface UserWaitOutcome {
  status: UserRequestStatus;
  reason: string;
  remainingSec?: number;
}

export interface UserRequestsOptions {
  /** A prompt appeared or went away in a tab. */
  onChange?: (tabId: number) => void;
  now?: () => number;
  /** How long one call waits at most (default USER_WAIT_SLICE_MS). */
  sliceMs?: number;
}

export function clampUserTimeoutSec(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return DEFAULT_USER_REQUEST_TIMEOUT_SEC;
  return Math.min(Math.ceil(value), MAX_USER_REQUEST_TIMEOUT_SEC);
}

export class UserRequests {
  private readonly byTab = new Map<number, Entry>();
  private nextId = 1;
  private readonly now: () => number;
  private readonly sliceMs: number;

  constructor(private readonly options: UserRequestsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sliceMs = options.sliceMs ?? USER_WAIT_SLICE_MS;
  }

  /** The prompt up in this tab, if any. */
  pendingFor(tabId: number): { id: string; reason: string } | null {
    const e = this.byTab.get(tabId);
    return e && e.status === "waiting" ? { id: e.id, reason: e.reason } : null;
  }

  /** Whether any prompt is up. */
  anyPending(): boolean {
    for (const e of this.byTab.values()) if (e.status === "waiting") return true;
    return false;
  }

  /** Put a prompt up in the tab (replacing one already there, which ends as cancelled). */
  start(tabId: number, reason: string, timeoutSec: number): string {
    const old = this.byTab.get(tabId);
    if (old) this.settle(old, "cancelled");
    const id = `u${this.nextId++}`;
    const ms = timeoutSec * 1000;
    const entry: Entry = {
      id,
      tabId,
      reason,
      deadline: this.now() + ms,
      status: "waiting",
      timer: setTimeout(() => this.settle(entry, "timeout"), ms),
      wake: new Set(),
    };
    this.byTab.set(tabId, entry);
    this.options.onChange?.(tabId);
    return id;
  }

  /** The user pressed Done or Cancel. Returns the tab, or undefined for an unknown or finished request. */
  answer(id: string, answer: "done" | "cancelled"): number | undefined {
    for (const e of this.byTab.values()) {
      if (e.id === id && e.status === "waiting") {
        this.settle(e, answer);
        return e.tabId;
      }
    }
    return undefined;
  }

  /** The tab closed, or the user pressed Stop. */
  cancelTab(tabId: number): void {
    const e = this.byTab.get(tabId);
    if (e) this.settle(e, "cancelled");
  }

  cancelAll(): void {
    for (const e of [...this.byTab.values()]) this.settle(e, "cancelled");
  }

  /** Drop the tab's request entirely (the tab is gone and nobody will ask). */
  forget(tabId: number): void {
    this.cancelTab(tabId);
    this.byTab.delete(tabId);
  }

  /**
   * Wait (at most one slice) for the tab's request to be answered. Returns
   * "waiting" if it is still up afterwards. A final answer is reported once,
   * then forgotten. Throws if the tab has no request.
   */
  async wait(tabId: number): Promise<UserWaitOutcome> {
    const e = this.byTab.get(tabId);
    if (!e) {
      throw new MethodError(ErrorCodes.InvalidParams, `no request_user is waiting in tab ${tabId}`, undefined, {
        next: "Call request_user to ask the user for something first.",
      });
    }
    if (e.status === "waiting") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, this.sliceMs);
        function done() {
          clearTimeout(timer);
          e!.wake.delete(done);
          resolve();
        }
        e.wake.add(done);
      });
    }
    if (e.status === "waiting") {
      return { status: "waiting", reason: e.reason, remainingSec: Math.max(0, Math.ceil((e.deadline - this.now()) / 1000)) };
    }
    if (this.byTab.get(tabId) === e) this.byTab.delete(tabId);
    return { status: e.status, reason: e.reason };
  }

  private settle(e: Entry, status: Exclude<UserRequestStatus, "waiting">): void {
    if (e.status !== "waiting") return;
    e.status = status;
    clearTimeout(e.timer);
    for (const wake of [...e.wake]) wake();
    // A replaced request is gone for good.
    if (this.byTab.get(e.tabId) !== e) return;
    this.options.onChange?.(e.tabId);
  }
}
