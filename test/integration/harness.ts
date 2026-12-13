// Shared harness for the Chrome for Testing integration tests: a throwaway
// profile under .test-profiles/, the native host registered into it with
// install.sh, and headless Chrome loading extension/dist. Requires `npm run
// build` first (`npm test` does that). CHROME_PATH overrides the browser.
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LineDecoder, encodeLine } from "@hermes-browser-control/shared";

export const repoRoot = resolve(import.meta.dirname, "../..");
export const chromePath =
  process.env.CHROME_PATH ?? "/home/sudipnext/.hermes/tools/chromium-1254/chrome-linux64/chrome";
export const chromeAvailable = existsSync(chromePath);
export const extensionDir = join(repoRoot, "extension/dist/chrome");
export const mcpServerEntry = join(repoRoot, "mcp-server/dist/main.js");

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

export function runInstall(args: string[]): SpawnSyncReturns<string> {
  return spawnSync(join(repoRoot, "scripts/install.sh"), args, { encoding: "utf8" });
}

function requestOnce(socketPath: string, message: unknown): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(socketPath, () => socket.write(encodeLine(message)));
    const decoder = new LineDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("no response within 10s"));
    }, 10_000);
    socket.on("data", (chunk: Buffer) => {
      const [first] = decoder.push(chunk);
      if (first === undefined) return;
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(first);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const isBusy = (reply: unknown) => (reply as { event?: string; data?: { code?: string } })?.data?.code === "busy";

/**
 * One request over a fresh socket connection; returns the first line back.
 * The host serves one client at a time and only notices the previous
 * connection closed once it reads the EOF, so under load a quick reconnect
 * can be turned away with a `busy` event: retry those.
 */
export async function socketRequest(socketPath: string, message: unknown): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const reply = await requestOnce(socketPath, message);
    if (!isBusy(reply) || attempt >= 20) return reply;
    await sleep(50);
  }
}

export const fixturesDir = join(repoRoot, "bench/fixtures");

export interface FixtureServer {
  /** http://127.0.0.1:<port> */
  origin: string;
  /** The same server as http://localhost:<port>: a different site, for cross-origin frames. */
  crossOrigin: string;
  /** URL of a fixture page, e.g. url("form.html"). */
  url(page: string, query?: string): string;
  close(): Promise<void>;
}

/** How long /api/poll holds a request before answering 204 (the page then asks again). */
const LONG_POLL_MS = 25_000;

/**
 * Serves bench/fixtures/ (see bench/README.md) on 127.0.0.1 with a random
 * port, plus two endpoints the fixtures use: /api/results answers after
 * ?delay= ms (default 1500) and /api/poll is a long-poll that never has news.
 */
export async function startFixtureServer(): Promise<FixtureServer> {
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (url.pathname === "/api/results") {
      const delay = Math.min(Math.max(Number(url.searchParams.get("delay") ?? 1500) || 0, 0), 30_000);
      later(delay, () => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ results: [1, 2, 3].map((n) => ({ id: `r${n}`, title: `Result ${n}` })) }));
      });
      return;
    }
    if (url.pathname === "/api/poll") {
      later(LONG_POLL_MS, () => {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
      });
      return;
    }
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const file = join(fixturesDir, name);
    if (!/^[\w.-]+\.html$/.test(name) || !existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end(`no fixture ${name}`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(readFileSync(file));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    crossOrigin: `http://localhost:${port}`,
    url: (page, query) => `${origin}/${page}${query ? `?${query}` : ""}`,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      // Long-polls keep connections open; don't wait for them.
      for (const socket of sockets) socket.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

export class TestBrowser {
  readonly profileDir: string;
  /** Short path: unix socket paths are capped at 108 bytes and the worktree path is long. */
  readonly socketPath: string;
  readonly logPath: string;
  chrome: ChildProcess | undefined;
  output = "";

  constructor(name: string, opts: { socketPath?: string } = {}) {
    const profilesRoot = join(repoRoot, ".test-profiles");
    mkdirSync(profilesRoot, { recursive: true });
    this.profileDir = mkdtempSync(join(profilesRoot, `${name}-`));
    const runtimeDir = process.env.XDG_RUNTIME_DIR ?? tmpdir();
    this.socketPath = opts.socketPath ?? join(runtimeDir, `hcc-test-${name}-${process.pid}.sock`);
    this.logPath = join(this.profileDir, "native-host.log");
  }

  /** Register the native host for this profile only. */
  install(): SpawnSyncReturns<string> {
    return runInstall(["--no-build", "--user-data-dir", this.profileDir]);
  }

  /**
   * defaultSocket: don't set HERMES_BROWSER_CONTROL_SOCKET, so the host picks
   * its socket path itself (the constructor's socketPath must match it).
   */
  launch(extraArgs: string[] = [], opts: { extensionDir?: string; env?: NodeJS.ProcessEnv; defaultSocket?: boolean } = {}): void {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...opts.env,
      HERMES_BROWSER_CONTROL_SOCKET: this.socketPath,
      HERMES_BROWSER_CONTROL_LOG: this.logPath,
    };
    if (opts.defaultSocket) delete env.HERMES_BROWSER_CONTROL_SOCKET;
    this.chrome = spawn(
      chromePath,
      [
        "--headless=new",
        // Throwaway test browser; Ubuntu's AppArmor blocks the sandbox for
        // binaries outside /opt and /usr.
        "--no-sandbox",
        `--user-data-dir=${this.profileDir}`,
        `--load-extension=${opts.extensionDir ?? extensionDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        ...extraArgs,
        "about:blank",
      ],
      {
        // The host inherits Chrome's environment.
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.chrome.stdout?.on("data", (d) => (this.output += d));
    this.chrome.stderr?.on("data", (d) => (this.output += d));
  }

  async waitForSocket(timeoutMs = 20_000): Promise<void> {
    try {
      await waitFor(() => existsSync(this.socketPath), timeoutMs, `the native host socket\n${this.output}`);
    } catch (err) {
      const log = existsSync(this.logPath) ? readFileSync(this.logPath, "utf8") : "(no host log)";
      throw new Error(`${(err as Error).message}\nhost log:\n${log}`);
    }
  }

  /** The socket exists and the extension answers ping through it. */
  async waitForReady(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    await this.waitForSocket(timeoutMs);
    for (let i = 0; ; i++) {
      const reply = (await socketRequest(this.socketPath, { id: `ready-${i}`, method: "ping" }).catch((e) => e)) as {
        result?: { pong?: boolean };
      };
      if (reply?.result?.pong) return;
      if (Date.now() > deadline) throw new Error(`the extension never answered ping: ${String(reply)}`);
      await sleep(100);
    }
  }

  /** SIGTERM Chrome's process group and wait for it to exit (SIGKILL after 5 s). */
  async stop(): Promise<void> {
    const chrome = this.chrome;
    if (!chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null) return;
    const exited = new Promise((r) => chrome.once("exit", () => r(true)));
    process.kill(-chrome.pid, "SIGTERM");
    // Don't SIGKILL after a clean exit: the native host (same process group)
    // is still removing its socket.
    if (await Promise.race([exited, sleep(5000).then(() => false)])) return;
    try {
      process.kill(-chrome.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
    rmSync(this.profileDir, { recursive: true, force: true });
  }
}
