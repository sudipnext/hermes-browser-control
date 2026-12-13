// batch end to end in Chrome: fill a whole form in one call (text fields, a
// select, a checkbox, a radio, submit) with one effects report; stop at a
// confirm dialog and skip the rest; stop when a click navigates; and refuse
// the whole batch, running nothing, when one step is invalid.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { FORM_PAGE } from "./form-fixture.js";
import { TestBrowser, chromeAvailable, mcpServerEntry } from "./harness.js";

const DONE = `<!doctype html><title>Later</title><main><h1>Saved for later</h1></main>`;

describe.skipIf(!chromeAvailable)("batch in Chrome", () => {
  const browser = new TestBrowser("batch");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let pageUrl: string;
  let serverStderr = "";

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return { result, texts: result.content.map((c) => (c.type === "text" ? c.text : "")) };
  }
  async function call(name: string, args: Record<string, unknown> = {}) {
    const { result, texts } = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${texts.join("\n")}\nserver stderr:\n${serverStderr}`);
    return texts;
  }
  const page = <T = unknown>(expression: string) => cdp.evaluate(pageUrl, expression) as Promise<T>;
  const reload = async () => {
    await call("navigate", { url: pageUrl, report: "none" });
  };

  beforeAll(async () => {
    http = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/done" ? DONE : FORM_PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    pageUrl = `${origin}/signup`;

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
    await call("tab_create", { url: pageUrl });
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("fills and submits the form in one call, with one effects report", async () => {
    const started = Date.now();
    const [steps, effects] = await call("batch", {
      steps: [
        { tool: "type", args: { target: { label: "Full name" }, text: "Ann Lee" } },
        { tool: "form_input", args: { target: { label: "Email" }, value: "ann@example.com" } },
        { tool: "form_input", args: { target: { role: "combobox", name: "Country" }, value: "Nepal" } },
        { tool: "click", args: { target: { role: "radio", name: "Pro" } } },
        { tool: "form_input", args: { target: { label: "I accept the terms" }, value: true } },
        { tool: "click", args: { target: { role: "button", name: "Create account" } } },
        { tool: "wait_for", args: { text: "Welcome, Ann Lee", timeoutMs: 5000 } },
      ],
    });
    const elapsed = Date.now() - started;
    console.log(`batch of 7 steps: ${elapsed} ms\n${steps}\n${effects}`);
    const lines = steps!.split("\n");
    expect(lines[0]).toMatch(/^Batch on tab \d+: all 7 steps ran\.$/);
    expect(lines.slice(1).map((l) => l.replace(/:.*/, ""))).toEqual([
      "1. type",
      "2. form_input",
      "3. form_input",
      "4. click",
      "5. form_input",
      "6. click",
      "7. wait_for",
    ]);
    expect(lines.slice(1).every((l) => /^\d+\. \w+: ok/.test(l))).toBe(true);
    expect(lines[2]).toMatch(/textbox "Email", value "ann@example\.com"/);
    expect(lines[7]).toMatch(/matched/);
    // One report for the whole batch.
    expect(effects).toMatch(/^Effects/);
    expect(effects).toMatch(/Welcome, Ann Lee/);
    expect(await page("window.submitted")).toEqual({ name: "Ann Lee", email: "ann@example.com", country: "np", plan: "pro", terms: true });
  });

  it("stops at a confirm dialog: the rest is skipped and the dialog tool is next", async () => {
    await reload();
    const { result, texts } = await callRaw("batch", {
      steps: [
        { tool: "type", args: { target: { label: "Full name" }, text: "Bo" } },
        { tool: "click", args: { target: { text: "Clear form" } } },
        { tool: "type", args: { target: { label: "Email" }, text: "never@example.com" } },
        { tool: "click", args: { target: { role: "button", name: "Create account" } } },
      ],
    });
    expect(result.isError).toBeFalsy();
    const lines = texts[0]!.split("\n");
    expect(lines[0]).toMatch(
      /^Batch on tab \d+: stopped after step 2 of 4: it opened a JavaScript confirm "Clear the form\?"; steps 3-4 skipped\. Handle it with the dialog tool, then continue from step 3\.$/,
    );
    expect(lines[1]).toMatch(/^1\. type: ok/);
    expect(lines[2]).toMatch(/^2\. click: ok.*; opened a JavaScript confirm "Clear the form\?"$/);
    expect(lines.slice(3)).toEqual(["3. type: skipped", "4. click: skipped"]);
    expect(texts[1]).toMatch(/dialog opened: confirm "Clear the form\?"/);
    // The dialog is still open; the dialog tool answers it.
    await call("dialog", { action: "dismiss" });
    expect(await page("window.resetDone")).toBe(true);
    expect(await page("email.value")).toBe("");
    expect(await page("window.submitted")).toBeNull();
  });

  it("stops when a click navigates, unless stopOnNavigation is false", async () => {
    await reload();
    const { texts } = await callRaw("batch", {
      steps: [
        { tool: "click", args: { target: { role: "link", name: "Finish later" } } },
        { tool: "type", args: { target: { label: "Email" }, text: "x@example.com" } },
      ],
    });
    expect(texts[0]).toMatch(/^Batch on tab \d+: stopped after step 1 of 2: the tab navigated from \S+\/signup to \S+\/done; step 2 skipped/);
    expect(texts[1]).toMatch(/navigat/i);

    await reload();
    const [steps] = await call("batch", {
      stopOnNavigation: false,
      steps: [
        { tool: "click", args: { target: { role: "link", name: "Finish later" } } },
        { tool: "wait_for", args: { text: "Saved for later", timeoutMs: 5000 } },
      ],
    });
    expect(steps).toMatch(/^Batch on tab \d+: all 2 steps ran\./);
  });

  it("runs nothing when one step is invalid or points at a tab outside the group", async () => {
    await reload();
    const bad = await callRaw("batch", {
      steps: [
        { tool: "type", args: { target: { label: "Full name" }, text: "Never" } },
        { tool: "click", args: {} },
      ],
    });
    expect(bad.result.isError).toBe(true);
    expect(bad.texts[0]).toMatch(/^Step 2 \(click\): .*No step ran\. Next: .*\[invalid_params\]$/s);

    const outside = await callRaw("batch", {
      steps: [
        { tool: "type", args: { target: { label: "Full name" }, text: "Never" } },
        { tool: "key", args: { keys: "Tab", tabId: 999999 } },
      ],
    });
    expect(outside.result.isError).toBe(true);
    expect(outside.texts[0]).toMatch(/^Step 2 \(key\): .*999999/s);
    expect(await page("document.getElementById('name').value")).toBe("");
  });
});
