// Tab lifecycle and user takeover end to end against Chrome for Testing:
// tab_create's task label and keep, tabs_finish, Take over / Resume from the
// control bar (user_took_over in between), and request_user answered with
// the control bar's Done button.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const PAGE = `<!doctype html>
<title>Lifecycle test</title>
<style>body { margin: 0; font: 16px sans-serif; } #btn { position: absolute; left: 200px; top: 150px; width: 120px; height: 40px; }</style>
<button id="btn">Press</button>
<script>window.clicks = 0; btn.addEventListener("click", () => window.clicks++);</script>`;

interface DomNode {
  nodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  nodeValue?: string;
}

function walk(node: DomNode, visit: (n: DomNode, inShadow: boolean) => void, inShadow = false): void {
  visit(node, inShadow);
  for (const child of node.children ?? []) walk(child, visit, inShadow);
  for (const root of node.shadowRoots ?? []) walk(root, visit, true);
}

const cls = (n: DomNode) => {
  const a = n.attributes ?? [];
  const i = a.indexOf("class");
  return i >= 0 && i % 2 === 0 ? (a[i + 1] ?? "") : "";
};

describe.skipIf(!chromeAvailable)("tab lifecycle, takeover and request_user against Chrome", () => {
  const browser = new TestBrowser("lifecycle");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let serverStderr = "";

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as CallToolResult;
  }
  const textOf = (r: CallToolResult) => (r.content[0]?.type === "text" ? r.content[0].text : "");
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return JSON.parse(textOf(result));
  }

  async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 5_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (ok(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(50);
    }
  }

  /** The control bar's texts and buttons, through the closed shadow root. */
  async function bar(url: string) {
    const session = await cdp.sessionFor(url);
    const { root } = await cdp.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, session);
    const buttons = new Map<string, DomNode>();
    const texts: string[] = [];
    walk(root, (n, inShadow) => {
      if (!inShadow) return;
      const c = cls(n);
      for (const name of ["takeover", "done", "cancel", "stop", "pause"]) if (new RegExp(`\\b${name}\\b`).test(c)) buttons.set(name, n);
      if (n.nodeName === "#text" && n.nodeValue?.trim()) texts.push(n.nodeValue.trim());
    });
    return { session, buttons, texts };
  }

  /** A real (trusted) click on a control bar button, as the user would. */
  async function press(url: string, name: string) {
    const b = await poll(() => bar(url), (v) => v.buttons.has(name), `the ${name} button`);
    const node = b.buttons.get(name)!;
    const { model } = await cdp.send<{ model: { border: number[] } }>("DOM.getBoxModel", { nodeId: node.nodeId }, b.session);
    const [x1, y1, x2, , , y3] = model.border as [number, number, number, number, number, number];
    const x = (x1 + x2) / 2;
    const y = (y1 + y3) / 2;
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 }, b.session);
    }
  }

  let popupUrl = "";
  const popup = <T = any>(expression: string) => cdp.evaluate<T>(popupUrl, expression);

  beforeAll(async () => {
    http = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=800,600", "--force-device-scale-factor=1", "--remote-debugging-port=0"]);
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

    const { targetInfos } = await cdp.send<{ targetInfos: Array<{ type: string; url: string }> }>("Target.getTargets");
    const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.endsWith("/service-worker.js"));
    if (!worker) throw new Error(`no extension service worker: ${JSON.stringify(targetInfos)}`);
    popupUrl = new URL("popup.html", worker.url).href;
    await cdp.send("Target.createTarget", { url: popupUrl, newWindow: true });
    await poll(() => popup("document.readyState"), (s) => s === "complete", "the popup");
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    http?.closeAllConnections();
    await new Promise((r) => http?.close(r));
  });

  const titles = () => popup<string[]>("chrome.tabGroups.query({}).then((gs) => gs.map((g) => g.title))");
  const openTabs = () => popup<number[]>("chrome.tabs.query({}).then((ts) => ts.map((t) => t.id))");

  it("labels the group with the task and tabs_finish closes only the agent's unkept tabs", async () => {
    const report = (await call("tab_create", { url: `${origin}/report`, keep: true, task: "Filing expense report" })).tab;
    const scratch = (await call("tab_create", { url: `${origin}/scratch` })).tab;
    const extra = (await call("tab_create", { url: `${origin}/extra` })).tab;
    expect(await titles()).toContain("Hermes · Filing expense report");
    // The retitled group is still the Hermes group.
    expect((await call("tabs_list")).tabs.map((t: { id: number }) => t.id)).toEqual([report.id, scratch.id, extra.id]);

    const finished = await call("tabs_finish", { keep: [extra.id] });
    expect(finished.closed).toEqual([scratch.id]);
    expect(finished.kept.map((t: { id: number }) => t.id)).toEqual([report.id, extra.id]);
    expect(finished.notOwned).toEqual([]);
    const open = await openTabs();
    expect(open).toContain(report.id);
    expect(open).toContain(extra.id);
    expect(open).not.toContain(scratch.id);

    await call("tab_close", { tabId: extra.id });
  });

  it("Take over in the control bar fails calls with user_took_over until Resume", async () => {
    const tab = (await call("tab_create", { url: `${origin}/takeover` })).tab;
    const url = `${origin}/takeover`;
    await call("click", { tabId: tab.id, x: 260, y: 170 });
    expect(await cdp.evaluate(url, "window.clicks")).toBe(1);

    await press(url, "takeover");
    const refused = await poll(
      () => callRaw("click", { tabId: tab.id, x: 260, y: 170 }),
      (r) => r.isError === true,
      "the takeover",
    );
    expect(textOf(refused)).toMatch(/took over tab.*Take over in the Hermes control bar.*Next: Stop acting.*Resume.*\[user_took_over\]$/s);
    expect(textOf(await callRaw("read_page", { tabId: tab.id }))).toMatch(/\[user_took_over\]$/);
    expect(await cdp.evaluate(url, "window.clicks")).toBe(1);
    const shown = await poll(() => bar(url), (b) => b.texts.some((t) => /You have control/.test(t)), "the takeover bar");
    expect(shown.texts).toContain("Resume");

    await press(url, "takeover"); // now Resume
    await poll(
      () => callRaw("click", { tabId: tab.id, x: 260, y: 170 }),
      (r) => !r.isError,
      "the handback",
    );
    expect(await cdp.evaluate(url, "window.clicks")).toBe(2);
  });

  it("request_user shows the reason and returns done when the user presses Done", async () => {
    const url = `${origin}/takeover`;
    const tabId = (await call("tabs_list")).tabs.find((t: { url: string }) => t.url === url).id;
    const asked = call("request_user", { tabId, reason: "Please log in, then press Done", timeoutSec: 60 });
    await poll(() => bar(url), (b) => b.texts.some((t) => t.includes("Please log in, then press Done")), "the request");
    await sleep(200);
    await press(url, "done");
    const result = await asked;
    expect(result).toMatchObject({ tabId, status: "done", reason: "Please log in, then press Done", tab: { id: tabId } });
    // Reported once: nothing left to wait for.
    expect(textOf(await callRaw("wait_user", { tabId }))).toMatch(/^No request_user is waiting.*\[invalid_params\]$/s);

    const cancelled = call("request_user", { tabId, reason: "Solve the captcha", timeoutSec: 60 });
    await poll(() => bar(url), (b) => b.texts.some((t) => t.includes("Solve the captcha")), "the second request");
    await press(url, "cancel");
    expect(await cancelled).toMatchObject({ status: "cancelled" });
  });

  it("tabs_finish closes the rest; the label goes once nothing is kept", async () => {
    const finished = await call("tabs_finish");
    expect(finished.closed).toHaveLength(1); // the takeover tab
    // The report tab was opened with keep: it and the label stay.
    expect(finished.kept).toHaveLength(1);
    expect(await titles()).toContain("Hermes · Filing expense report");
    await call("tab_close", { tabId: finished.kept[0].id });
    expect(await call("tabs_finish")).toEqual({ closed: [], kept: [], notOwned: [] });
    const fresh = (await call("tab_create", {})).tab;
    expect(await titles()).toContain("Hermes");
    expect(await titles()).not.toContain("Hermes · Filing expense report");
    await call("tabs_finish");
    expect(await openTabs()).not.toContain(fresh.id);
  });
});
