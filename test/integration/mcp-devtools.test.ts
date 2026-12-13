// read_console and read_network end to end in Chrome for Testing: a page that
// logs, throws, and makes a failing fetch on load.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const PAGE = `<!doctype html>
<title>Devtools test</title>
<p id="out">loading</p>
<script>
  console.log("page booting", { build: 7 });
  console.error("config missing: %s", "API_URL");
  setTimeout(() => { throw new TypeError("widget is undefined"); }, 0);
  fetch("/api/items?token=s3cret", { method: "POST", headers: { Authorization: "Bearer abc" }, body: JSON.stringify({ q: 1, password: "pw" }) })
    .then((r) => r.text())
    .then((t) => (out.textContent = "done: " + t));
</script>`;

const OTHER = `<!doctype html><title>Other</title><script>console.log("other page")</script>`;

describe.skipIf(!chromeAvailable)("read_console and read_network against Chrome", () => {
  const browser = new TestBrowser("devtools");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let port: number;
  let serverStderr = "";

  function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  }

  async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return textOf(result);
  }

  /** Poll a tool until its text matches (events arrive asynchronously). */
  async function until(name: string, args: Record<string, unknown>, re: RegExp): Promise<string> {
    let last = "";
    for (let i = 0; i < 50; i++) {
      last = await callText(name, args);
      if (re.test(last)) return last;
      await sleep(100);
    }
    throw new Error(`${name} never matched ${re}:\n${last}`);
  }

  beforeAll(async () => {
    http = createServer((req, res) => {
      if (req.url?.startsWith("/api/items")) {
        res.writeHead(500, { "content-type": "application/json", "set-cookie": "sid=abc" });
        res.end(JSON.stringify({ error: "database is down" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/other" ? OTHER : PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    port = (http.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;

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
    await callText("tab_create", { url: `${origin}/app` });
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("read_console shows what the page logged before Hermes attached, filtered by level", async () => {
    const all = await until("read_console", {}, /widget is undefined/);
    expect(all).toMatch(/^Console of tab \d+ \(http:\/\/127\.0\.0\.1:\d+\/app\): showing \d+ of \d+ matching messages/);
    // Replayed messages have no object previews.
    expect(all).toMatch(/ log page booting Object  \(http:\/\/127\.0\.0\.1:\d+\/app:5\)/);
    expect(all).toContain(" error config missing: API_URL");
    expect(all).toMatch(/ error \[exception\] Uncaught TypeError: widget is undefined/);
    // In time order, even though Chrome replays each domain separately.
    const times = all.split("\n").filter((l) => /^\d\d:/.test(l)).map((l) => l.slice(0, 12));
    expect(times).toEqual([...times].sort());

    // Messages logged once Runtime is on carry object previews.
    await cdp.evaluate(`${origin}/app`, 'console.warn("live", { build: 8 })');
    await until("read_console", { level: "warning" }, / warning live \{build: 8\}/);

    const errors = await callText("read_console", { level: "error", pattern: "widget" });
    expect(errors).toMatch(/showing 1 of 1 matching/);
    expect(errors).not.toContain("page booting");
  });

  it("read_network says capture started late, then sees the failing fetch after a reload", async () => {
    const first = await callText("read_network", {});
    expect(first).toMatch(/Note: Network capture started at .* after this page loaded.*reload/);

    await callText("navigate", { action: "reload" });
    const failing = await until("read_network", { status: "5xx" }, /POST 500/);
    expect(failing).not.toContain("Note: Network capture started");
    const line = failing.split("\n").find((l) => l.includes("POST 500"))!;
    expect(line).toMatch(/^\S+ \d\d:\d\d:\d\d\.\d{3} POST 500 Fetch \d+ms \S+ http:\/\/127\.0\.0\.1:\d+\/api\/items\?token=\[redacted\]$/);

    const document = await callText("read_network", { resourceType: "document" });
    expect(document).toMatch(/GET 200 Document .*\/app$/m);

    const requestId = line.split(" ")[0]!;
    const detail = await callText("read_network", { bodyFor: requestId });
    const json = JSON.parse(detail.slice(detail.indexOf("{")));
    expect(json).toMatchObject({ requestId, method: "POST", status: 500, state: "done" });
    expect(json.requestHeaders.Authorization).toBe("[redacted]");
    // Chrome keeps Set-Cookie out of these headers; nothing of the cookie shows up anyway.
    expect(JSON.stringify(json)).not.toContain("sid=abc");
    expect(JSON.stringify(json)).not.toContain("s3cret");
    expect(json.requestBody).toBe('{"q":1,"password":"[redacted]"}');
    expect(json.responseBody).toBe('{"error":"database is down"}');

    // The browser's own message about the failed load is in the console too.
    await until("read_console", { pattern: "status of 500" }, /error \[browser\] Failed to load resource/);
  });

  it("clear empties a buffer, and a cross-origin navigation starts over", async () => {
    const cleared = await callText("read_network", { clear: true, limit: 1 });
    expect(cleared).toContain("The buffer was cleared after this read.");
    expect(await callText("read_network", {})).toMatch(/showing 0 of 0 matching requests/);

    // localhost is another origin than 127.0.0.1.
    await cdp.approveSites([`http://localhost:${port}`]);
    await callText("navigate", { url: `http://localhost:${port}/other` });
    const console = await until("read_console", {}, /other page/);
    expect(console).not.toContain("widget is undefined");
    const network = await callText("read_network", {});
    expect(network).toMatch(/GET 200 Document .*localhost:\d+\/other$/m);
    expect(network).not.toContain("/api/items");
  });
});
