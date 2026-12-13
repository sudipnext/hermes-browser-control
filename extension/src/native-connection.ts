// Keeps a native messaging port to the host open, reconnecting with
// exponential backoff whenever it drops (host not installed, host crashed,
// host exited because another instance owns the socket, ...).
//
// With fallbackHostNames, a host name the browser can't find is followed at
// once by the next one: an install from before the rename registered the
// host as com.sudipnext.hermes_chrome_control.

export interface PortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (message: unknown) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}

export interface NativeConnectionOptions {
  hostName: string;
  /** Tried in order, without backoff, while the browser reports the host as not installed. */
  fallbackHostNames?: string[];
  connect: (hostName: string) => PortLike;
  onMessage: (message: unknown, port: PortLike) => void;
  /** The port opened (true) or dropped (false). */
  onStateChange?: (connected: boolean) => void;
  /** Read after a disconnect, e.g. chrome.runtime.lastError?.message. */
  lastError?: () => string | undefined;
  log?: (...args: unknown[]) => void;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** A port that stays up this long resets the backoff. */
  stableAfterMs?: number;
}

/**
 * What the browser reports when no manifest for the host name is installed:
 * Chrome "Specified native messaging host not found.", Firefox "No such
 * native application ...".
 */
const HOST_NOT_FOUND = /native messaging host not found|no such native application/i;

export class NativeConnection {
  private port: PortLike | null = null;
  private timer: unknown = null;
  private delayMs: number;
  private connectedAt = 0;
  private stopped = false;
  /** Index into hostNames of the name being tried. */
  private hostIndex = 0;
  private readonly hostNames: string[];
  private readonly opts: Required<Omit<NativeConnectionOptions, "lastError" | "onStateChange" | "fallbackHostNames">> &
    Pick<NativeConnectionOptions, "lastError" | "onStateChange">;

  constructor(options: NativeConnectionOptions) {
    this.opts = {
      log: () => {},
      setTimer: (cb, ms) => setTimeout(cb, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
      initialDelayMs: 1000,
      maxDelayMs: 30_000,
      stableAfterMs: 10_000,
      ...options,
    };
    this.delayMs = this.opts.initialDelayMs;
    this.hostNames = [options.hostName, ...(options.fallbackHostNames ?? [])];
  }

  /** The host name of the current (or last tried) port. */
  get hostName(): string {
    return this.hostNames[this.hostIndex]!;
  }

  get connected(): boolean {
    return this.port !== null;
  }

  /** Current backoff delay; exposed for tests. */
  get nextDelayMs(): number {
    return this.delayMs;
  }

  start(): void {
    this.stopped = false;
    if (!this.port && this.timer === null) this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.opts.clearTimer(this.timer);
    this.timer = null;
    const port = this.port;
    this.port = null;
    port?.disconnect();
    if (port) this.opts.onStateChange?.(false);
  }

  /** Send to the host. Returns false if there is no open port. */
  send(message: unknown): boolean {
    if (!this.port) return false;
    this.port.postMessage(message);
    return true;
  }

  private connect(): void {
    this.timer = null;
    let port: PortLike;
    try {
      port = this.opts.connect(this.hostName);
    } catch (err) {
      this.opts.log("connectNative threw", err);
      if (this.tryNextHostName(err instanceof Error ? err.message : String(err))) return;
      this.scheduleReconnect();
      return;
    }
    this.port = port;
    this.connectedAt = this.opts.now();
    port.onMessage.addListener((message) => this.opts.onMessage(message, port));
    this.opts.onStateChange?.(true);
    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = null;
      const error = this.opts.lastError?.();
      this.opts.log("native host disconnected", this.hostName, error);
      this.opts.onStateChange?.(false);
      if (this.tryNextHostName(error)) return;
      if (this.opts.now() - this.connectedAt >= this.opts.stableAfterMs) {
        this.delayMs = this.opts.initialDelayMs;
      }
      this.scheduleReconnect();
    });
  }

  /**
   * After the browser reported the current host name as not installed, try
   * the next one right away. Returns false when there is none left; the next
   * attempt then starts again from the first name.
   */
  private tryNextHostName(error: string | undefined): boolean {
    if (this.stopped) return false;
    if (error && HOST_NOT_FOUND.test(error) && this.hostIndex < this.hostNames.length - 1) {
      this.hostIndex++;
      this.opts.log(`trying native host ${this.hostName}`);
      this.timer = this.opts.setTimer(() => this.connect(), 0);
      return true;
    }
    if (error && HOST_NOT_FOUND.test(error)) this.hostIndex = 0;
    return false;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.opts.maxDelayMs);
    this.opts.log(`reconnecting in ${delay} ms`);
    this.timer = this.opts.setTimer(() => this.connect(), delay);
  }
}
