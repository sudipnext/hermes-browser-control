// js read and write modes end to end, in Chrome for Testing (read mode runs in
// an isolated world) and Firefox (read mode runs in the page under a guard
// scoped to the call): every family of page change is refused in read mode
// and leaves the page as it was, GET fetch works, the page's own scripts keep
// working, and write mode acts and points to the dedicated tools.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestFirefox, firefoxAvailable } from "./firefox.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";

const PAGE = `<!doctype html>
<title>JS modes</title>
<form id="f" action="/submitted"><input id="name" value="Ann"> <input type="checkbox" id="agree"> <button id="go">Send</button></form>
<ul id="list"><li>one</li><li>two</li></ul>
<a id="link" href="/elsewhere">Away</a>
<p id="clock" style="color: rgb(0, 0, 255)">0</p>
<iframe id="frame" src="/frame"></iframe>
<script>
  window.state = { clicks: 0, submits: 0, focused: 0, ticks: 0, popups: 0 };
  document.getElementById("go").addEventListener("click", (e) => { e.preventDefault(); state.clicks++; });
  document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); state.submits++; });
  document.getElementById("name").addEventListener("focus", () => state.focused++);
  setInterval(() => { state.ticks++; document.getElementById("clock").textContent = String(state.ticks); }, 20);
</script>`;

const FRAME = `<!doctype html><title>Frame</title><p id="inner">inside</p>`;

/** Code that must be refused in read mode, and what the error names. */
const BLOCKED: Array<[string, string, RegExp]> = [
  ["click", `document.getElementById("go").click()`, /HTMLElement\.click\(\)/],
  ["dispatchEvent", `document.getElementById("go").dispatchEvent(new MouseEvent("click", { bubbles: true }))`, /dispatchEvent/],
  ["focus", `document.getElementById("name").focus()`, /HTMLElement\.focus\(\)/],
  ["form submit", `document.getElementById("f").submit()`, /HTMLFormElement\.submit\(\)/],
  ["requestSubmit", `document.getElementById("f").requestSubmit()`, /requestSubmit/],
  ["appendChild", `document.getElementById("list").appendChild(document.createElement("li"))`, /appendChild/],
  ["remove", `document.querySelector("li").remove()`, /Element\.remove\(\)/],
  ["append moves a page node", `document.createElement("div").append(document.querySelector("li"))`, /append/],
  ["setAttribute", `document.getElementById("go").setAttribute("disabled", "")`, /setAttribute/],
  ["removeAttribute", `document.getElementById("link").removeAttribute("href")`, /removeAttribute/],
  ["toggleAttribute", `document.getElementById("go").toggleAttribute("hidden")`, /toggleAttribute/],
  ["innerHTML", `document.getElementById("list").innerHTML = "<li>x</li>"`, /innerHTML/],
  ["outerHTML", `document.getElementById("list").outerHTML = "<b>x</b>"`, /outerHTML/],
  ["textContent", `document.getElementById("link").textContent = "changed"`, /textContent/],
  ["value", `document.getElementById("name").value = "Bob"`, /\.value/],
  ["checked", `document.getElementById("agree").checked = true`, /\.checked/],
  ["style property", `document.getElementById("clock").style.color = "red"`, /color/],
  ["style setProperty", `document.getElementById("clock").style.setProperty("color", "red")`, /setProperty/],
  ["dataset", `document.getElementById("go").dataset.x = "1"`, /dataset\.x/],
  ["classList", `document.getElementById("go").classList.add("x")`, /DOMTokenList\.add/],
  ["location.href", `location.href = "/elsewhere"; 1`, /navigating to .*\/elsewhere/],
  ["location.hash", `location.hash = "#moved"; 1`, /navigating to .*#moved/],
  ["history.pushState", `history.pushState({}, "", "/pushed")`, /History\.pushState/],
  ["window.open", `window.open("/popup")`, /window\.open\(\)/],
  ["POST fetch", `await fetch("/api", { method: "POST", body: "x" })`, /fetch\(\) with method POST/],
  ["POST XMLHttpRequest", `const x = new XMLHttpRequest(); x.open("POST", "/api"); x.send("x")`, /XMLHttpRequest\.open\(\) with method POST/],
  ["a same-origin frame", `document.getElementById("frame").contentDocument.getElementById("inner").textContent = "x"`, /textContent/],
  ["a caught attempt", `try { document.getElementById("go").click() } catch (e) {} ; "went on"`, /HTMLElement\.click\(\)/],
];

/** What the page looks like when nothing changed it (ticks aside). */
const SNAPSHOT = `JSON.stringify({
  clicks: state.clicks, submits: state.submits, focused: state.focused,
  items: [...document.querySelectorAll("li")].map((li) => li.textContent),
  go: document.getElementById("go").outerHTML,
  clock: document.getElementById("clock").getAttribute("style"),
  link: document.getElementById("link").outerHTML,
  name: document.getElementById("name").value,
  agree: document.getElementById("agree").checked,
  color: document.getElementById("clock").style.color,
  url: location.href,
  history: history.length,
  inner: document.getElementById("frame").contentDocument.getElementById("inner").textContent,
})`;

interface Harness {
  /** Call a tool; returns the raw result. */
  callRaw(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  /** Evaluate in the page's own world (not through Hermes). */
  page<T>(expression: string): Promise<T>;
  posts(): number;
  url(): string;
}

function textOf(r: CallToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

function suite(h: () => Harness): void {
  const js = async (args: Record<string, unknown>) => {
    const r = await h().callRaw("js", args);
    if (r.isError) throw new Error(`js failed: ${textOf(r)}`);
    return JSON.parse(textOf(r)) as { output: string; mode: string; hint?: string; type: string };
  };
  const jsError = async (args: Record<string, unknown>) => {
    const r = await h().callRaw("js", args);
    expect(r.isError, textOf(r)).toBe(true);
    return textOf(r);
  };
  let before = "";

  it("reads in read mode by default: DOM, computed style, detached scratch DOM", async () => {
    // Let the frame load.
    for (let i = 0; i < 50 && !(await h().page<boolean>(`!!document.getElementById("frame").contentDocument?.getElementById("inner")`)); i++) await sleep(100);
    before = await h().page<string>(SNAPSHOT);
    const read = await js({ code: `[document.title, [...document.querySelectorAll("li")].map((li) => li.textContent)]` });
    expect(read).toMatchObject({ mode: "read", output: '["JS modes",["one","two"]]' });
    expect(read.hint).toBeUndefined();
    expect((await js({ code: `getComputedStyle(document.getElementById("clock")).color` })).output).toBe('"rgb(0, 0, 255)"');
    // Detached elements aren't the page: building one to decode HTML is fine.
    expect((await js({ code: `const d = document.createElement("div"); d.innerHTML = "a &amp; b"; d.setAttribute("x", "1"); d.textContent` })).output).toBe('"a & b"');
    expect((await js({ code: `new DOMParser().parseFromString("<p>z</p>", "text/html").body.textContent` })).output).toBe('"z"');
    expect((await js({ code: `document.getElementById("frame").contentDocument.getElementById("inner").textContent` })).output).toBe('"inside"');
  });

  it("allows GET and HEAD fetch in read mode", async () => {
    expect((await js({ code: `await (await fetch("/api")).json()` })).output).toBe('{"ok":true}');
    expect((await js({ code: `(await fetch("/api", { method: "HEAD" })).status` })).output).toBe("200");
    expect((await js({ code: `await new Promise((r) => { const x = new XMLHttpRequest(); x.open("GET", "/api"); x.onload = () => r(x.responseText); x.send(); })` })).output).toBe('"{\\"ok\\":true}"');
  });

  for (const [name, code, api] of BLOCKED) {
    it(`refuses ${name} in read mode, and nothing changes`, async () => {
      const text = await jsError({ code });
      expect(text).toMatch(/^js is read-only by default: the script tried /);
      expect(text).toMatch(api);
      expect(text).toMatch(/Nothing changed in the page\. Next: .*click, type, form_input or navigate.*mode: "write".* \[js_read_only\]$/s);
      // Navigation is cancelled asynchronously; give it a moment to have not happened.
      await sleep(50);
      expect(await h().page<string>(SNAPSHOT)).toBe(before);
    });
  }

  it("sent no POST and opened no tab", async () => {
    expect(h().posts()).toBe(0);
    const tabs = JSON.parse(textOf(await h().callRaw("tabs_list", {}))).tabs as unknown[];
    expect(tabs).toHaveLength(1);
  });

  it("leaves the page's own scripts working", async () => {
    const ticks = await h().page<number>("state.ticks");
    await sleep(200);
    expect(await h().page<number>("state.ticks")).toBeGreaterThan(ticks);
    // The page's click(), setAttribute() and history are its own, unpatched.
    expect(await h().page<number>(`document.getElementById("go").click(), state.clicks`)).toBe(1);
    expect(await h().page<string>(`document.getElementById("go").setAttribute("data-x", "1"), document.getElementById("go").dataset.x`)).toBe("1");
    expect(await h().page<boolean>(`String(HTMLElement.prototype.click).includes("[native code]")`)).toBe(true);
    // The page can still navigate itself (each check puts the URL back, the harness finds the tab by URL).
    const restore = `history.replaceState(null, "", "/modes")`;
    expect(await h().page<string>(`(() => { location.hash = "#page-moved"; const h = location.hash; ${restore}; return h; })()`)).toBe("#page-moved");
    expect(await h().page<string>(`(() => { history.pushState({}, "", "/modes?pushed=1"); const q = location.search; ${restore}; return q; })()`)).toBe("?pushed=1");
  });

  it("runs as before in write mode, with a hint after clicks and typing", async () => {
    const clicked = await js({ mode: "write", code: `document.getElementById("go").click(); state.clicks` });
    expect(clicked).toMatchObject({ mode: "write", output: "2" });
    expect(clicked.hint).toMatch(/did page actions by hand \(click\)\. Next time use click with a target or ref/);
    const typed = await js({ mode: "write", code: `document.getElementById("name").value = "Bob"; document.getElementById("name").dispatchEvent(new Event("input", { bubbles: true })); 1` });
    expect(typed.hint).toMatch(/\(type\).*type or form_input/);
    expect(await h().page<string>(`document.getElementById("name").value`)).toBe("Bob");
    const plain = await js({ mode: "write", code: `document.getElementById("clock").dataset.seen = "yes"; document.title` });
    expect(plain.hint).toBeUndefined();
    expect(await h().page<string>(`document.getElementById("clock").dataset.seen`)).toBe("yes");
    // The page's own clicks after the call aren't counted against anyone.
    expect(await h().page<number>(`document.getElementById("go").click(), state.clicks`)).toBe(3);
  });

  it("rejects an unknown mode before running anything", async () => {
    expect(await jsError({ mode: "admin", code: "1" })).toMatch(/mode/);
  });

  it("lets the page follow its own link after read-mode calls (last: it leaves the page)", async () => {
    await js({ code: "document.title" });
    await h().page<number>(`setTimeout(() => document.getElementById("link").click(), 0), 1`);
    let now = "";
    for (let i = 0; i < 50 && !now.endsWith("/elsewhere"); i++) {
      await sleep(100);
      now = (JSON.parse(textOf(await h().callRaw("tabs_list", {}))).tabs as Array<{ url: string }>)[0]!.url;
    }
    expect(now).toMatch(/\/elsewhere$/);
  });
}

function server(): { start(): Promise<string>; stop(): Promise<void>; posts(): number } {
  let http: Server;
  let posts = 0;
  return {
    async start() {
      http = createServer((req, res) => {
        const path = (req.url ?? "/").split("?")[0];
        if (path === "/api") {
          if (req.method === "POST") posts++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(path === "/frame" ? FRAME : path === "/modes" ? PAGE : `<!doctype html><title>${path}</title>`);
      });
      await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    },
    async stop() {
      await new Promise((r) => http?.close(r));
    },
    posts: () => posts,
  };
}

describe.skipIf(!chromeAvailable)("js modes in Chrome", () => {
  const browser = new TestBrowser("js-modes");
  const http = server();
  let client: Client;
  let cdp: CdpClient;
  let url = "";
  let stderr = "";

  beforeAll(async () => {
    const origin = await http.start();
    url = `${origin}/modes`;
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
    transport.stderr?.on("data", (d) => (stderr += d));
    client = new Client({ name: "js-modes-test", version: "0" });
    await client.connect(transport);
    const created = (await client.callTool({ name: "tab_create", arguments: { url } })) as CallToolResult;
    expect(created.isError, `${textOf(created)}\n${stderr}`).toBeFalsy();
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await http.stop();
  });

  suite(() => ({
    callRaw: async (name, args) => (await client.callTool({ name, arguments: args })) as CallToolResult,
    page: async <T,>(expression: string) => (await cdp.evaluate(url, `(${expression})`)) as T,
    posts: http.posts,
    url: () => url,
  }));

  it("runs read mode in its own world: the page's variables aren't there", async () => {
    const r = (await client.callTool({ name: "js", arguments: { code: "typeof state" } })) as CallToolResult;
    expect(JSON.parse(textOf(r)).output).toBe('"undefined"');
  });
});

describe.skipIf(!firefoxAvailable)("js modes in Firefox", () => {
  const firefox = new TestFirefox("js-modes");
  const http = server();
  let client: Client;
  let url = "";
  let stderr = "";

  beforeAll(async () => {
    const origin = await http.start();
    url = `${origin}/modes`;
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
    client = new Client({ name: "js-modes-firefox", version: "0" });
    await client.connect(transport);
    const created = (await client.callTool({ name: "tab_create", arguments: { url } })) as CallToolResult;
    expect(created.isError, `${textOf(created)}\n${stderr}`).toBeFalsy();
    // The first js asks; "Always allow this site" covers the rest.
    const running = client.callTool({ name: "js", arguments: { code: "1" } }, undefined, { timeout: 120_000 });
    let always: unknown;
    for (let i = 0; i < 100 && !always; i++) {
      always = await firefox.bidi!.barButton(url, "allow-always").catch(() => undefined);
      if (!always) await sleep(150);
    }
    await firefox.bidi!.click(url, always as never);
    const first = (await running) as CallToolResult;
    expect(first.isError, textOf(first)).toBeFalsy();
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await firefox.dispose();
    await http.stop();
  });

  suite(() => ({
    callRaw: async (name, args) => (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as CallToolResult,
    // BiDi evaluate wraps the expression in JSON.stringify(...): parenthesise comma sequences.
    page: async <T,>(expression: string) => (await firefox.bidi!.evaluate(url, `(${expression})`)) as T,
    posts: http.posts,
    url: () => url,
  }));
});
