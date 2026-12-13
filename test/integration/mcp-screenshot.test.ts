// Screenshots of tabs the user isn't looking at: a background tab in the
// Hermes group renders no frames on its own, and its document reports
// visibilityState "hidden". The extension must still capture it, without
// activating it, and within a few seconds.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry } from "./harness.js";

const page = (colour: string) => `<!doctype html>
<title>${colour}</title>
<style>html, body { margin: 0; height: 100%; background: ${colour}; }</style>
<p>${colour}</p>`;

interface Meta {
  tabId: number;
  format: string;
  width: number;
  height: number;
  scale: number;
}

const SCREENSHOT_BUDGET_MS = 10_000;

describe.skipIf(!chromeAvailable)("screenshots of background tabs", () => {
  const browser = new TestBrowser("shot");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let serverStderr = "";

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  }

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    const first = result.content[0];
    const text = first?.type === "text" ? first.text : "";
    if (result.isError) throw new Error(`${name} failed: ${text}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(text);
  }

  async function screenshot(args: Record<string, unknown>): Promise<{ data: string; meta: Meta; ms: number }> {
    const started = Date.now();
    const result = await callRaw("screenshot", args);
    const ms = Date.now() - started;
    const [image, text] = result.content;
    if (result.isError || image?.type !== "image" || text?.type !== "text") {
      throw new Error(`screenshot failed after ${ms} ms: ${JSON.stringify(result.content).slice(0, 500)}`);
    }
    return { data: image.data, meta: JSON.parse(text.text), ms };
  }

  const visibility = (url: string) => cdp.evaluate<string>(url, "document.visibilityState");

  beforeAll(async () => {
    http = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page(req.url?.includes("red") ? "red" : "blue"));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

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
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("captures a background tab of the Hermes group without activating it", async () => {
    const red = (await call("tab_create", { url: `${origin}/red` })).tab.id as number;
    // Opening a second tab sends the first one to the background.
    const blue = (await call("tab_create", { url: `${origin}/blue` })).tab.id as number;
    expect(await visibility(`${origin}/red`)).toBe("hidden");

    const shot = await screenshot({ tabId: red });
    expect(shot.meta).toMatchObject({ tabId: red, format: "jpeg" });
    expect(Buffer.from(shot.data, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(Math.max(shot.meta.width, shot.meta.height)).toBeLessThanOrEqual(1568);
    expect(shot.ms).toBeLessThan(SCREENSHOT_BUDGET_MS);

    // Still in the background: the screenshot didn't switch tabs on the user.
    const tabs = (await call("tabs_list")).tabs as { id: number; active: boolean }[];
    expect(tabs.find((t) => t.id === blue)?.active).toBe(true);
    expect(tabs.find((t) => t.id === red)?.active).toBe(false);

    // And the foreground tab still captures, quickly.
    const front = await screenshot({ tabId: blue });
    expect(front.meta.tabId).toBe(blue);
    expect(front.ms).toBeLessThan(SCREENSHOT_BUDGET_MS);
    if (process.env.SCREENSHOT_TIMINGS) console.info(`background ${shot.ms} ms, foreground ${front.ms} ms`);
  });

  it("captures a background tab repeatedly", async () => {
    const tabs = (await call("tabs_list")).tabs as { id: number; active: boolean }[];
    const background = tabs.find((t) => !t.active)!.id;
    const times: number[] = [];
    for (let i = 0; i < 3; i++) times.push((await screenshot({ tabId: background })).ms);
    if (process.env.SCREENSHOT_TIMINGS) console.info(`background repeats: ${times.join(", ")} ms`);
    for (const ms of times) expect(ms).toBeLessThan(SCREENSHOT_BUDGET_MS);
  });
});
