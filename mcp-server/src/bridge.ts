// Client side of the unix socket the native host listens on. Connects on the
// first request, reconnects on the next request after the socket drops, and
// times out requests the extension never answers.
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import {
  BROWSER_LABELS,
  ErrorCodes,
  FrameTooLargeError,
  LineDecoder,
  encodeLine,
  isErrorResponse,
  isEvent,
  isResponse,
  type BrowserName,
  type ErrorEffect,
  type ErrorHint,
  type Message,
} from "@hermes-browser-control/shared";

/** "The Chrome extension is not connected: ..." (or Firefox's). */
export function notConnectedMessage(browser: BrowserName): string {
  const label = BROWSER_LABELS[browser];
  return `The ${label} extension is not connected: ${label} is closed or the Hermes extension is off`;
}

/** The next step for a browser that isn't connected. */
export function notConnectedNext(browser: BrowserName): string {
  const label = BROWSER_LABELS[browser];
  return `Ask the user to open ${label} with the Hermes extension enabled, then retry (status shows the connection).`;
}

/** Nothing was sent: the socket isn't there. */
function notConnectedError(browser: BrowserName, detail = ""): BridgeError {
  return new BridgeError(ErrorCodes.ExtensionDisconnected, `${notConnectedMessage(browser)}${detail}`, {
    next: notConnectedNext(browser),
    effect: "none",
  });
}

export const NOT_CONNECTED_MESSAGE = notConnectedMessage("chrome");

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;

export class BridgeError extends Error {
  readonly next?: string;
  readonly effect?: ErrorEffect;

  constructor(
    readonly code: string,
    message: string,
    hint: ErrorHint = {},
  ) {
    super(message);
    this.name = "BridgeError";
    if (hint.next !== undefined) this.next = hint.next;
    if (hint.effect !== undefined) this.effect = hint.effect;
  }
}

export type Connector = (socketPath: string) => Promise<Duplex>;

export interface BridgeOptions {
  socketPath: string;
  /** Opens the socket; tests pass a fake. Defaults to a unix socket connection. */
  connect?: Connector;
  requestTimeoutMs?: number;
  log?: (...args: unknown[]) => void;
  /** The browser at the other end, named in error messages. Default: chrome. */
  browser?: BrowserName;
}

export type EventListener = (event: string, data: unknown) => void;

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Connect to a unix socket, failing with NOT_CONNECTED_MESSAGE if nobody listens. */
export function connectUnixSocket(
  socketPath: string,
  timeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
  browser: BrowserName = "chrome",
): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(notConnectedError(browser, " (connect timed out)"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // ENOENT: no socket file (host not running). ECONNREFUSED: stale file.
      const detail = err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "" : ` (${err.message})`;
      reject(notConnectedError(browser, detail));
    });
  });
}

export class SocketBridge {
  private socket: Duplex | null = null;
  private connecting: Promise<Duplex> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly connect: Connector;
  private readonly requestTimeoutMs: number;
  private readonly log: (...args: unknown[]) => void;
  private readonly eventListeners = new Set<EventListener>();
  /** "Chrome" or "Firefox", for error messages. */
  private readonly label: string;

  /** Listen for events from the extension (other than the host's error events). */
  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  constructor(private readonly options: BridgeOptions) {
    this.label = BROWSER_LABELS[options.browser ?? "chrome"];
    this.connect = options.connect ?? ((path) => connectUnixSocket(path, undefined, options.browser));
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
  }

  get socketPath(): string {
    return this.options.socketPath;
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  /** Connect now if not connected; rejects like a request would. */
  async connectNow(): Promise<void> {
    await this.ensureConnected();
  }

  /**
   * Send one request and resolve with its result. Rejects with BridgeError:
   * the extension's own error code, `extension_disconnected` if there is no
   * host or the socket dropped mid-request, or `timeout`.
   */
  async request<R = unknown>(method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<R> {
    const socket = await this.ensureConnected();
    const id = this.nextId++;
    let line: Uint8Array;
    try {
      line = encodeLine(params === undefined ? { id, method } : { id, method, params });
    } catch (err) {
      const code = err instanceof FrameTooLargeError ? ErrorCodes.MessageTooLarge : ErrorCodes.Internal;
      throw new BridgeError(code, (err as Error).message, { effect: "none" });
    }
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    return new Promise<R>((resolve, reject) => {
      if (socket.destroyed || !socket.writable) {
        reject(notConnectedError(this.options.browser ?? "chrome"));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(ErrorCodes.Timeout, `no response to ${method} from the ${this.label} extension within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (r: unknown) => void, reject, timer });
      socket.write(line);
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
    this.failAll(new BridgeError(ErrorCodes.ExtensionDisconnected, "the MCP server closed its connection to the extension"));
  }

  private ensureConnected(): Promise<Duplex> {
    if (this.socket) return Promise.resolve(this.socket);
    this.connecting ??= this.connect(this.options.socketPath)
      .then((socket) => {
        this.attach(socket);
        return socket;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  private attach(socket: Duplex): void {
    this.socket = socket;
    this.log("connected to", this.options.socketPath);
    const decoder = new LineDecoder();
    // Set when the host explains why it is about to close the connection.
    let closeReason: BridgeError | null = null;

    socket.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (err) {
        this.log("bad data from native host:", err);
        closeReason = new BridgeError(ErrorCodes.Internal, `the native host sent unreadable data (${(err as Error).message})`, {
          next: "Retry once; if it happens again, ask the user to reinstall Hermes Browser Control (doctor checks the setup).",
        });
        socket.destroy();
        return;
      }
      for (const message of messages) {
        const error = this.handleMessage(message as Message);
        if (error) closeReason = error;
      }
    });
    socket.on("error", (err) => this.log("socket error:", err));
    // The host ended its side: treat as a full close.
    socket.on("end", () => socket.destroy());
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      this.log("disconnected from native host");
      this.failAll(
        closeReason ??
          new BridgeError(
            ErrorCodes.ExtensionDisconnected,
            `the ${this.label} extension disconnected (${this.label} closed or the extension was reloaded)`,
            { next: `Call status; retry once ${this.label} is back, or ask the user to reopen it.` },
          ),
      );
    });
  }

  /** Returns a close reason if the message is the host's error event. */
  private handleMessage(message: Message): BridgeError | null {
    if (isResponse(message)) {
      const entry = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (!entry) return null; // timed out already
      this.pending.delete(message.id as number);
      clearTimeout(entry.timer);
      if (isErrorResponse(message)) {
        const { code, message: text, next, effect } = message.error;
        entry.reject(new BridgeError(code, text, { next, effect }));
      }
      else entry.resolve(message.result);
      return null;
    }
    if (isEvent(message) && message.event === "error") {
      const data = (message.data ?? {}) as { code?: string; message?: string };
      if (data.code === "busy") {
        return new BridgeError(ErrorCodes.Busy, `another MCP client is already connected to the ${this.label} extension`);
      }
      return new BridgeError(data.code ?? ErrorCodes.Internal, data.message ?? "the native host reported an error");
    }
    if (isEvent(message)) {
      for (const listener of this.eventListeners) {
        try {
          listener(message.event, message.data);
        } catch (err) {
          this.log("event listener failed:", err);
        }
      }
    }
    return null;
  }

  private failAll(error: BridgeError): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
