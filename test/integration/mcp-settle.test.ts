// Settling after actions end to end in Chrome: a click that fetches and then
// renders returns after the results are on the page (no sleep in between); a
// page that never goes quiet hits the cap instead of hanging; a click that
// navigates waits for the new page; settle: false returns right away. Also
// prints the median latency settling adds to a click that changes nothing.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry } from "./harness.js";

const PAGE = `<!doctype html>
<title>Settle test</title>
<button id="search" onclick="search()">Search</button>
<button id="spin" onclick="spin()">Spin</button>
<button id="poll" onclick="poll()">Poll</button>
<button id="noop">Nothing</button>
<a id="next" href="/next">Next page</a>
<ul id="results"></ul>
<script>
  async function search() {
    const items = await (await fetch("/api/search")).json();
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = item;
      results.append(li);
    }
  }
  function spin() {
    let n = 0;
    setInterval(() => (document.title = "Spinning " + n++), 50);
  }
  function poll() {
    fetch("/api/hang").catch(() => {});
  }
</script>`;

const NEXT = `<!doctype html><title>Next</title><p id="arrived">Arrived</p>`;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe.skipIf(!chromeAvailable)("settling after actions in Chrome", () => {
  const browser = new TestBrowser("settle");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let pageUrl: string;
  let serverStderr = "";
  const hanging: ServerResponse[] = [];

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content[0];
    const text = first?.type === "text" ? first.text : "";
    if (result.isError) throw new Error(`${name} failed: ${text}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(text);
  }

  const evaluate = <T = unknown>(url: string, expression: string) => cdp.evaluate<T>(url, expression);
  const ref = async (name: string) => {
    const read = (await client.callTool({ name: "read_page", arguments: { filter: "interactive" } })) as CallToolResult;
    const text = read.content[0]?.type === "text" ? read.content[0].text : "";
    const line = text.split("\n").find((l) => l.includes(`"${name}" [`));
    const match = line?.match(/\[(e\d+)\]/);
    if (!match) throw new Error(`no ref for ${name} in:\n${text}`);
    return match[1]!;
  };

  beforeAll(async () => {
    http = createServer((req, res) => {
      if (req.url === "/api/search") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(["Result A", "Result B"]));
        }, 600);
      } else if (req.url === "/api/hang") {
        hanging.push(res); // a long poll: never answered
      } else if (req.url === "/next") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(NEXT);
        }, 700);
      } else {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(PAGE);
      }
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    pageUrl = `${origin}/settle`;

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
  });

  afterAll(async () => {
    for (const res of hanging) res.destroy();
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("navigate and tab_create report how the page settled after loading", async () => {
    const created = await call("tab_create", { url: pageUrl });
    expect(created.loaded).toBe(true);
    expect(created.settled).toMatch(/^(quiet|cap) after \d+ ms$/);
    const navigated = await call("navigate", { url: pageUrl });
    expect(navigated.settled).toMatch(/^quiet after \d+ ms$/);
  });

  it("a click that fetches returns once the results are on the page", async () => {
    const clicked = await call("click", { ref: await ref("Search") });
    expect(clicked.settled).toMatch(/^quiet after \d+ ms$/);
    expect(Number(clicked.settled.match(/(\d+) ms/)[1])).toBeGreaterThanOrEqual(600);
    // No sleep: the results are already there.
    expect(await evaluate(pageUrl, "results.children.length")).toBe(2);
  });

  it("a long poll alone doesn't hold the wait past the cap, and a spinner hits the cap", async () => {
    const t0 = Date.now();
    const polled = await call("click", { ref: await ref("Poll") });
    expect(polled.settled).toMatch(/^(quiet|cap) after \d+ ms$/);
    expect(Date.now() - t0).toBeLessThan(3_000);
    const t1 = Date.now();
    const spun = await call("click", { ref: await ref("Spin") });
    expect(spun.settled).toMatch(/^cap after 1[45]\d\d ms$/);
    expect(Date.now() - t1).toBeLessThan(3_000);
  });

  it("settle: false returns right after the input", async () => {
    const clicked = await call("click", { ref: await ref("Nothing"), settle: false });
    expect(clicked.settled).toBeUndefined();
  });

  it("a click that navigates waits for the new page", async () => {
    await call("navigate", { url: pageUrl });
    const clicked = await call("click", { ref: await ref("Next page") });
    expect(clicked.settled).toMatch(/^navigation after \d+ ms$/);
    expect(Number(clicked.settled.match(/(\d+) ms/)[1])).toBeGreaterThanOrEqual(700);
    expect(await evaluate(`${origin}/next`, "document.getElementById('arrived')?.textContent")).toBe("Arrived");
  });

  it("measures the latency settling adds to a click that changes nothing", async () => {
    await call("navigate", { url: pageUrl });
    const noop = await ref("Nothing");
    const timed = async (settle: boolean) => {
      const t0 = performance.now();
      await call("click", { ref: noop, settle });
      return performance.now() - t0;
    };
    await timed(true); // warm up
    const withSettle: number[] = [];
    const without: number[] = [];
    for (let i = 0; i < 9; i++) {
      without.push(await timed(false));
      withSettle.push(await timed(true));
    }
    const added = median(withSettle) - median(without);
    console.log(
      `no-op click: median ${median(without).toFixed(0)} ms without settle, ${median(withSettle).toFixed(0)} ms with; added ${added.toFixed(0)} ms`,
    );
    expect(added).toBeLessThan(600);
  });
});
