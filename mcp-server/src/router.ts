// One SocketBridge per browser, and which one a tool call goes to. Every tool
// takes an optional `browser` ("chrome" | "firefox"). Without it: the only
// connected browser, or with both connected the one the user touched last
// (Chrome if neither has reported activity yet). The result then says which.
import { AsyncLocalStorage } from "node:async_hooks";
import { BROWSERS, BROWSER_LABELS, ErrorCodes, Events, type BrowserName, type ErrorEffect } from "@hermes-browser-control/shared";
import type { ClientSocket } from "@hermes-browser-control/shared/socket-path";
import { BridgeError, SocketBridge, connectUnixSocket, type Connector, type EventListener } from "./bridge.js";

export const NO_BROWSER_MESSAGE =
  "No browser is connected: Chrome and Firefox are closed or the Hermes extension is off in both";

const NO_BROWSER_HINT = {
  next: "Ask the user to open Chrome or Firefox with the Hermes extension enabled, then retry (status shows the connection).",
  effect: "none",
} as const;

export interface RouterOptions {
  sockets: ClientSocket[];
  /** Opens a socket; tests pass a fake. */
  connect?: Connector;
  requestTimeoutMs?: number;
  log?: (...args: unknown[]) => void;
  now?: () => number;
}

/** Per tool call: the browser the agent asked for, and notes for the result. */
interface CallScope {
  browser?: BrowserName;
  notes: string[];
}

export class BrowserRouter {
  private readonly bridges = new Map<BrowserName, SocketBridge>();
  private readonly paths = new Map<BrowserName, string>();
  private readonly lastActivity = new Map<BrowserName, number>();
  private readonly scope = new AsyncLocalStorage<CallScope>();
  private readonly now: () => number;

  constructor(options: RouterOptions) {
    this.now = options.now ?? Date.now;
    for (const socket of options.sockets) {
      const connect = options.connect ?? ((path: string) => connectUnixSocket(path, undefined, socket.browser));
      this.paths.set(socket.browser, socket.path);
      // A host from before the rename (or a Chrome host before 0.2.0)
      // listens only on an older path.
      const fallbacks = socket.fallbacks ?? [];
      const connector: Connector =
        fallbacks.length > 0
          ? async (path) => {
              try {
                return await connect(path);
              } catch (err) {
                if (!(err instanceof BridgeError) || err.code !== ErrorCodes.ExtensionDisconnected) throw err;
                for (const [i, old] of fallbacks.entries()) {
                  try {
                    const conn = await connect(old);
                    this.paths.set(socket.browser, old);
                    return conn;
                  } catch (oldErr) {
                    const last = i === fallbacks.length - 1;
                    if (last || !(oldErr instanceof BridgeError) || oldErr.code !== ErrorCodes.ExtensionDisconnected) throw oldErr;
                  }
                }
                throw err;
              }
            }
          : connect;
      const bridge = new SocketBridge({
        socketPath: socket.path,
        connect: connector,
        requestTimeoutMs: options.requestTimeoutMs,
        log: options.log,
        browser: socket.browser,
      });
      bridge.onEvent((event) => {
        if (event === Events.UserActivity) this.lastActivity.set(socket.browser, this.now());
      });
      this.bridges.set(socket.browser, bridge);
    }
  }

  /** A router over one existing bridge (tests, single-browser setups). */
  static single(bridge: SocketBridge, browser: BrowserName = "chrome"): BrowserRouter {
    const router = new BrowserRouter({ sockets: [] });
    router.bridges.set(browser, bridge);
    router.paths.set(browser, bridge.socketPath);
    bridge.onEvent((event) => {
      if (event === Events.UserActivity) router.lastActivity.set(browser, router.now());
    });
    return router;
  }

  get browsers(): BrowserName[] {
    return BROWSERS.filter((b) => this.bridges.has(b));
  }

  socketPath(browser: BrowserName): string {
    return this.paths.get(browser) ?? "";
  }

  onEvent(listener: (browser: BrowserName, event: string, data: unknown) => void): void {
    for (const [browser, bridge] of this.bridges) {
      const forward: EventListener = (event, data) => listener(browser, event, data);
      bridge.onEvent(forward);
    }
  }

  /** Run one tool call with the browser the agent named (if any); returns the notes to append. */
  async withCall<T>(browser: BrowserName | undefined, run: () => Promise<T>): Promise<{ value: T; notes: string[] }> {
    const scope: CallScope = { browser, notes: [] };
    const value = await this.scope.run(scope, run);
    return { value, notes: scope.notes };
  }

  /** Connect where possible; the browsers that answer. */
  async connected(): Promise<BrowserName[]> {
    const up = await Promise.all(
      this.browsers.map(async (b) => {
        try {
          await this.bridges.get(b)!.connectNow();
          return b;
        } catch {
          return null;
        }
      }),
    );
    return up.filter((b): b is BrowserName => b !== null);
  }

  /** The browser a call without `browser` goes to, and why (when there was a choice). */
  async pickDefault(): Promise<{ browser: BrowserName; reason?: string }> {
    const browsers = this.browsers;
    if (browsers.length === 1) return { browser: browsers[0]! };
    const up = await this.connected();
    if (up.length === 0) {
      throw new BridgeError(ErrorCodes.ExtensionDisconnected, NO_BROWSER_MESSAGE, NO_BROWSER_HINT);
    }
    if (up.length === 1) return { browser: up[0]! };
    const ranked = [...up].sort((a, b) => (this.lastActivity.get(b) ?? 0) - (this.lastActivity.get(a) ?? 0));
    const browser = ranked[0]!;
    const other = ranked[1]!;
    const why = this.lastActivity.has(browser)
      ? `${BROWSER_LABELS[browser]} had the most recent user activity`
      : `neither has reported user activity yet`;
    return {
      browser,
      reason:
        `Used ${BROWSER_LABELS[browser]}: ${up.map((b) => BROWSER_LABELS[b]).join(" and ")} are both connected and ${why}. ` +
        `Pass browser: "${other}" to use ${BROWSER_LABELS[other]}.`,
    };
  }

  /** Send one request to the browser this call targets. */
  async request<R = unknown>(method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<R> {
    const scope = this.scope.getStore();
    let browser = scope?.browser;
    if (browser) {
      const bridge = this.bridges.get(browser);
      if (!bridge) throw notConnected(browser, "no socket is configured for it");
      try {
        return await bridge.request<R>(method, params, opts);
      } catch (err) {
        if (err instanceof BridgeError && err.code === ErrorCodes.ExtensionDisconnected && !bridge.connected) {
          // A dropped socket may have taken an action with it; a refused connect sent nothing.
          throw notConnected(browser, err.message, err.effect ?? "unknown");
        }
        throw err;
      }
    }
    const pick = await this.pickDefault().catch((err) => {
      if (err instanceof BridgeError && err.code === ErrorCodes.ExtensionDisconnected && this.bridges.size > 1) {
        throw new BridgeError(ErrorCodes.ExtensionDisconnected, NO_BROWSER_MESSAGE, NO_BROWSER_HINT);
      }
      throw err;
    });
    browser = pick.browser;
    if (pick.reason && scope && !scope.notes.includes(pick.reason)) scope.notes.push(pick.reason);
    return this.bridges.get(browser)!.request<R>(method, params, opts);
  }

  /** Send to one named browser (status, doctor). */
  requestTo<R = unknown>(browser: BrowserName, method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<R> {
    const bridge = this.bridges.get(browser);
    if (!bridge) return Promise.reject(notConnected(browser, "no socket is configured for it"));
    return bridge.request<R>(method, params, opts);
  }

  close(): void {
    for (const bridge of this.bridges.values()) bridge.close();
  }
}

/** "<Browser> is not connected: <why>", where why is a reason or the bridge's own error. */
function notConnected(browser: BrowserName, why: string, effect: ErrorEffect = "none"): BridgeError {
  const label = BROWSER_LABELS[browser];
  const message = `${label} is not connected: ${why.charAt(0).toLowerCase()}${why.slice(1)}`;
  return new BridgeError(ErrorCodes.BrowserNotConnected, message, {
    next: `Call status to see which browsers are connected, or ask the user to open ${label} with the Hermes extension enabled.`,
    effect,
  });
}
