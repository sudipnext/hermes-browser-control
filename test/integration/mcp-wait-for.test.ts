// wait_for end to end through the real MCP server: text that arrives after a
// slow fetch, a spinner that goes away, an SPA route change and a real
// navigation matched by url, network idle, a ref that is removed, and the
// timeout path. Chrome over CDP; the Firefox block runs the same page checks
// through scripting.executeScript.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestFirefox, firefoxAvailable } from "./firefox.js";
import { TestBrowser, chromeAvailable, mcpServerEntry } from "./harness.js";

const PAGE = `<!doctype html>
<title>Wait test</title>
<button id="load" onclick="load()">Load results</button>
<button id="route" onclick="route()">Open orders</button>
<button id="fetches" onclick="fetches()">Fetch three</button>
<button id="close" onclick="setTimeout(() => banner.remove(), 400)">Close banner</button>
<div id="banner"><button>Dismiss banner</button></div>
<div id="spinner" class="spinner">Loading…</div>
<ul id="results"></ul>
<script>
  setTimeout(() => (spinner.style.display = "none"), 900);
  async function load() {
    const items = await (await fetch("/api/slow")).json();
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = item;
      results.append(li);
    }
  }
  function route() {
    setTimeout(() => {
      history.pushState({}, "", "/orders/42");
      document.title = "Order 42";
    }, 500);
  }
  async function fetches() {
    for (let i = 0; i < 3; i++) await fetch("/api/slow");
  }
</script>`;

function startServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/api/slow") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(["Result for shoes", "Result for socks"]));
      }, 700);
    } else if (path === "/later") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>Later</title><p>Arrived later</p>");
      }, 600);
    } else {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    }
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })),
  );
}

const textOf = (r: CallToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

function refIn(tree: string, name: string): string {
  const line = tree.split("\n").find((l) => l.includes(`"${name}" [`));
  const ref = line && /\[(e\d+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no ref for ${name} in:\n${tree}`);
  return ref;
}

describe.skipIf(!chromeAvailable)("wait_for in Chrome", () => {
  const browser = new TestBrowser("wait-for");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let pageUrl: string;
  let serverStderr = "";

  async function raw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args }, undefined, { timeout: 70_000 })) as CallToolResult;
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await raw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    // Action tools add an Effects block after the JSON one.
    const first = result.content[0];
    return JSON.parse(first?.type === "text" ? first.text : "");
  }
  const ref = async (name: string) => refIn(textOf(await raw("read_page", { filter: "interactive" })), name);
  /** Click without the built-in settle, so wait_for does the waiting. */
  const click = async (name: string) => call("click", { ref: await ref(name), settle: false });

  beforeAll(async () => {
    ({ server: http, origin } = await startServer());
    pageUrl = `${origin}/wait`;
    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=1000,700", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    cdp = await CdpClient.connect(browser.profileDir);
    await cdp.approveSites([origin]);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_BROWSER_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);
    await call("tab_create", { url: pageUrl, settle: false });
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("returns once a spinner is gone", async () => {
    await call("navigate", { url: pageUrl, settle: false });
    const out = await call("wait_for", { selectorGone: ".spinner", textGone: "Loading" });
    expect(out.matched).toEqual(['textGone "Loading"', 'selectorGone ".spinner"']);
    expect(out.elapsedMs).toBeLessThan(5_000);
    expect(await cdp.evaluate(pageUrl, "getComputedStyle(spinner).display")).toBe("none");
  });

  it("returns as soon as text from a slow fetch appears", async () => {
    await click("Load results");
    const t0 = Date.now();
    const out = await call("wait_for", { text: "result for SHOES", selector: "#results li" });
    expect(out.matched).toEqual(['text "result for SHOES"', 'selector "#results li"']);
    expect(out.elapsedMs).toBeGreaterThanOrEqual(400);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(await cdp.evaluate(pageUrl, "results.children.length")).toBe(2);
  });

  it("matches an SPA route change by url glob and title", async () => {
    await click("Open orders");
    const out = await call("wait_for", { url: "*/orders/*", title: "order 42" });
    expect(out).toMatchObject({ url: `${origin}/orders/42`, title: "Order 42" });
    expect(out.elapsedMs).toBeGreaterThanOrEqual(300);
  });

  it("follows a real navigation with a /regex/ url", async () => {
    await call("navigate", { url: pageUrl, settle: false });
    await cdp.evaluate(pageUrl, "setTimeout(() => (location.href = '/later'), 100), 1");
    const out = await call("wait_for", { url: "/\\/later$/", text: "Arrived later" });
    expect(out).toMatchObject({ url: `${origin}/later`, title: "Later" });
  });

  it("waits for the network to go idle", async () => {
    await call("navigate", { url: pageUrl, settle: false });
    await click("Fetch three");
    const out = await call("wait_for", { networkIdle: true });
    expect(out.matched).toEqual(["networkIdle"]);
    // Three 700 ms requests in a row, then 500 ms of quiet.
    expect(out.elapsedMs).toBeGreaterThanOrEqual(2_000);
  });

  it("waits for a ref to be removed", async () => {
    const banner = await ref("Dismiss banner");
    await click("Close banner");
    const out = await call("wait_for", { refGone: banner });
    expect(out.matched).toEqual([`refGone ${banner}`]);
    expect(out.elapsedMs).toBeGreaterThanOrEqual(200);
  });

  it("times out with the url, title and nearby text, and changes nothing", async () => {
    await call("navigate", { url: pageUrl, settle: false });
    const t0 = Date.now();
    const result = await raw("wait_for", { text: "Result for hats", timeoutMs: 600 });
    const elapsed = Date.now() - t0;
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toMatch(/text "Result for hats" still didn't hold/);
    expect(text).toContain(`"Wait test" at ${pageUrl}`);
    expect(text).toContain("Load results");
    expect(text).toMatch(/Nothing changed in the browser\. Next: .*wait_for.* \[wait_timeout\]$/);
    expect(elapsed).toBeGreaterThanOrEqual(600);
    expect(elapsed).toBeLessThan(3_000);
  });

  it("rejects an invalid selector without waiting", async () => {
    const result = await raw("wait_for", { selector: "div[", timeoutMs: 5_000 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/\[invalid_params\]$/);
  });
});

describe.skipIf(!firefoxAvailable)("wait_for in Firefox", () => {
  const firefox = new TestFirefox("wait-for");
  let server: Server;
  let origin = "";
  let client: Client;
  let stderr = "";
  let tabId = 0;
  let url = "";

  async function raw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: { browser: "firefox", tabId, ...args } }, undefined, {
      timeout: 120_000,
    })) as CallToolResult;
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = await raw(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}\n${stderr}`);
    return JSON.parse(textOf(r));
  }
  const page = (expression: string) => firefox.bidi!.evaluate(url, expression);

  beforeAll(async () => {
    ({ server, origin } = await startServer());
    const install = firefox.install();
    expect(install.status, install.stderr).toBe(0);
    await firefox.launch({ env: { HERMES_BROWSER_CONTROL_BIDI: "off" } });
    await firefox.waitForReady();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: {
        ...(process.env as Record<string, string>),
        HERMES_BROWSER_CONTROL_SOCKET_FIREFOX: firefox.socketPath,
        HERMES_BROWSER_CONTROL_SOCKET_CHROME: `${firefox.socketPath}.none`,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (stderr += d));
    client = new Client({ name: "firefox-wait-for-test", version: "0" });
    await client.connect(transport);
    url = `${origin}/wait`;
    tabId = (await call("tab_create", { url, settle: false })).tab.id;
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
    await new Promise((r) => server?.close(r));
  });

  it("waits for a spinner to go, then for text from a slow fetch", async () => {
    const gone = await call("wait_for", { selectorGone: ".spinner" });
    expect(gone.matched).toEqual(['selectorGone ".spinner"']);
    await page("load(), 1");
    const out = await call("wait_for", { text: "Result for socks", networkIdle: true });
    expect(out.matched).toEqual(['text "Result for socks"', "networkIdle"]);
    expect(out.elapsedMs).toBeGreaterThanOrEqual(400);
  });

  it("matches an SPA route change by url", async () => {
    await page("route(), 1");
    const out = await call("wait_for", { url: "/orders/42" });
    expect(out.url).toBe(`${origin}/orders/42`);
    url = out.url;
  });

  it("waits for a ref to be removed", async () => {
    const tree = textOf(await raw("read_page", { filter: "interactive" }));
    const banner = refIn(tree, "Dismiss banner");
    await page("setTimeout(() => banner.remove(), 300), 1");
    expect((await call("wait_for", { refGone: banner })).matched).toEqual([`refGone ${banner}`]);
  });

  it("times out with wait_timeout", async () => {
    const r = await raw("wait_for", { text: "never there", timeoutMs: 500 });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/still didn't hold.*\[wait_timeout\]$/s);
  });
});
