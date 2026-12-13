// Stop and Pause. Every request from the agent goes through AgentControl.run:
//
// - Pause holds new requests (they wait, queued) until Resume; requests
//   already running finish. A request held longer than MAX_PAUSE_WAIT_MS
//   fails with paused_by_user.
// - Stop answers every running and queued request with stopped_by_user,
//   clears a pause, and runs the onStop hook (the service worker detaches the
//   debugger from all tabs there). The next request after a Stop also fails
//   with stopped_by_user, so an agent that was between calls learns about it;
//   the one after that runs normally.
import {
  ErrorCodes,
  MethodError,
  Methods,
  errorResponse,
  isRequest,
  type Response,
} from "@hermes-browser-control/shared";

/** Methods that never touch a page: not held by Pause or failed by Stop. */
const EXEMPT = new Set<string>([Methods.Ping]);

export const STOPPED_MESSAGE =
  "stopped by user: the user pressed Stop, ending Hermes's control of the browser";

export const PAUSED_MESSAGE =
  "paused by user: the user paused Hermes, so this call did not run";

/**
 * How long a request waits on a pause before it fails with paused_by_user:
 * under the MCP server's shortest request timeout (30 s), so the agent gets
 * that answer instead of a generic timeout.
 */
export const MAX_PAUSE_WAIT_MS = 25_000;

export interface AgentControlState {
  paused: boolean;
  /** Requests running or waiting on a pause. */
  pending: number;
}

export interface AgentControlOptions {
  /** Runs once per Stop, after pending requests were answered. */
  onStop?: () => void | Promise<void>;
  /** After the stop report was delivered and requests run normally again. */
  onStopReported?: () => void;
  /** Pause, resume, or the pending count changed. */
  onChange?: (state: AgentControlState) => void;
  /** Default MAX_PAUSE_WAIT_MS. */
  maxPauseWaitMs?: number;
}

interface Pending {
  id: string | number;
  method: string;
  settle: (response: Response) => void;
}

export class AgentControl {
  private paused = false;
  private stopUnreported = false;
  private stops = 0;
  private readonly pending = new Set<Pending>();
  private readonly waiting: Array<() => void> = [];
  private readonly maxPauseWaitMs: number;

  constructor(private readonly options: AgentControlOptions = {}) {
    this.maxPauseWaitMs = options.maxPauseWaitMs ?? MAX_PAUSE_WAIT_MS;
  }

  get state(): AgentControlState {
    return { paused: this.paused, pending: this.pending.size };
  }

  /** The method of the newest request running or waiting, or null when idle. */
  get current(): string | null {
    let method: string | null = null;
    for (const entry of this.pending) method = entry.method;
    return method;
  }

  /**
   * Run one message through `exec` (the dispatcher), subject to Stop and
   * Pause. Non-requests go straight through.
   */
  async run(message: unknown, exec: (message: unknown) => Promise<Response | null>): Promise<Response | null> {
    if (!isRequest(message) || EXEMPT.has(message.method)) return exec(message);
    const { id, method } = message;
    if (this.stopUnreported) {
      this.stopUnreported = false;
      this.options.onStopReported?.();
      return errorResponse(id, ErrorCodes.StoppedByUser, STOPPED_MESSAGE);
    }
    let settled = false;
    let resolve!: (response: Response) => void;
    const outcome = new Promise<Response>((r) => (resolve = r));
    const settle = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const entry: Pending = { id, method, settle };
    this.pending.add(entry);
    this.changed();
    try {
      if (this.paused) {
        const held = await new Promise<boolean>((release) => {
          const timer = setTimeout(() => {
            const i = this.waiting.indexOf(wake);
            if (i >= 0) this.waiting.splice(i, 1);
            release(false);
          }, this.maxPauseWaitMs);
          const wake = () => {
            clearTimeout(timer);
            release(true);
          };
          this.waiting.push(wake);
        });
        // Stop answered this request while it waited: don't run it.
        if (settled) return await outcome;
        if (!held) return errorResponse(id, ErrorCodes.PausedByUser, PAUSED_MESSAGE);
      }
      void exec(message).then(
        (response) => settle(response ?? errorResponse(id, ErrorCodes.Internal, "no response")),
        (err: unknown) => settle(errorResponse(id, ErrorCodes.Internal, String(err))),
      );
      return await outcome;
    } finally {
      this.pending.delete(entry);
      this.changed();
    }
  }

  /** How many times Stop was pressed; a long request remembers it to notice a Stop later. */
  get stopCount(): number {
    return this.stops;
  }

  /**
   * Between the steps of a long request (batch): throws stopped_by_user if
   * Stop was pressed since `since` (a stopCount), and waits out a pause like
   * a new request would (failing with paused_by_user after the same wait).
   */
  async checkpoint(since: number): Promise<void> {
    const stopped = () => new MethodError(ErrorCodes.StoppedByUser, STOPPED_MESSAGE);
    if (this.stops !== since) throw stopped();
    if (!this.paused) return;
    const held = await new Promise<boolean>((release) => {
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(wake);
        if (i >= 0) this.waiting.splice(i, 1);
        release(false);
      }, this.maxPauseWaitMs);
      const wake = () => {
        clearTimeout(timer);
        release(true);
      };
      this.waiting.push(wake);
    });
    if (this.stops !== since) throw stopped();
    if (!held) throw new MethodError(ErrorCodes.PausedByUser, PAUSED_MESSAGE);
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.changed();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const release of this.waiting.splice(0)) release();
    this.changed();
  }

  async stop(): Promise<void> {
    this.stopUnreported = true;
    this.stops++;
    this.paused = false;
    for (const entry of this.pending) {
      entry.settle(
        errorResponse(entry.id, ErrorCodes.StoppedByUser, `${STOPPED_MESSAGE} (${entry.method} was cancelled)`),
      );
    }
    // Waiters see their outcome settled and return without running.
    for (const release of this.waiting.splice(0)) release();
    this.changed();
    await this.options.onStop?.();
  }

  private changed(): void {
    this.options.onChange?.(this.state);
  }
}
