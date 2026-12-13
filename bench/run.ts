// `npm run bench`: scripted agent scenarios against the bench/fixtures pages
// in headless Chrome for Testing, driven through the MCP server like the
// mcp-*.test.ts integration tests. Each step records latency, success and the
// error code; the run prints a table and writes bench/results/<date>.json.
//
// The scenarios use only the tools that exist today, the way an agent would
// have to: steps that need a `js` workaround or a fixed `wait` are marked, so
// later changes can show them going away. Outcomes are checked over a separate
// DevTools connection, which isn't timed. A failing step doesn't fail the run;
// only a broken harness does.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "../test/integration/cdp.js";
import {
  TestBrowser,
  chromeAvailable,
  chromePath,
  mcpServerEntry,
  repoRoot,
  sleep,
  startFixtureServer,
  type FixtureServer,
} from "../test/integration/harness.js";

/** Why a step is there although a better tool would make it unnecessary. */
type Workaround = "js" | "sleep";

interface Step {
  scenario: string;
  step: string;
  tool: string;
  ms: number;
  ok: boolean;
  /** The [code] suffix of an error result, or "error" when it has none. */
  code?: string;
  workaround?: Workaround;
  /** For wait steps: the fixed delay. */
  waitMs?: number;
  note?: string;
}

interface ScenarioSummary {
  scenario: string;
  fixture: string;
  /** The page ended up in the intended state (checked over DevTools). */
  achieved: boolean;
  steps: number;
  failedSteps: number;
  jsSteps: number;
  waitSteps: number;
  fixedWaitMs: number;
  toolMs: number;
  /** Wall time including the agent think time the scenario simulates. */
  wallMs: number;
  detail?: string;
}

interface Outcome {
  result: CallToolResult;
  text: string;
  ok: boolean;
  code?: string;
}

const steps: Step[] = [];
const summaries: ScenarioSummary[] = [];

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

/** The ref on the first line for `role "name"` in a read_page tree, or undefined. */
function refIn(tree: string, role: string, name: string, after?: string): string | undefined {
  let lines = tree.split("\n");
  if (after) lines = lines.slice(Math.max(0, lines.findIndex((l) => l.includes(after))));
  const line = lines.find((l) => l.includes(`- ${role} ${JSON.stringify(name)} [`));
  return line?.match(/\[(e\d+)\]/)?.[1];
}

describe.skipIf(!chromeAvailable)("browser-control benchmark (Chrome)", () => {
  const browser = new TestBrowser("bench");
  let client: Client;
  let cdp: CdpClient;
  let fixtures: FixtureServer;
  let serverStderr = "";

  /** One timed MCP tool call, recorded as a step. */
  async function step(
    scenario: string,
    name: string,
    tool: string,
    args: Record<string, unknown> = {},
    mark: { workaround?: Workaround; note?: string } = {},
  ): Promise<Outcome> {
    const started = performance.now();
    let result: CallToolResult;
    try {
      result = (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000 })) as CallToolResult;
    } catch (err) {
      result = { content: [{ type: "text", text: `client error: ${(err as Error).message}` }], isError: true };
    }
    const ms = Math.round(performance.now() - started);
    const text = textOf(result);
    const ok = !result.isError;
    const code = ok ? undefined : (text.match(/\[([a-z_]+)\]\s*$/m)?.[1] ?? "error");
    steps.push({
      scenario,
      step: name,
      tool,
      ms,
      ok,
      ...(code ? { code } : {}),
      ...(mark.workaround ? { workaround: mark.workaround } : {}),
      ...(tool === "wait" ? { waitMs: args.ms as number } : {}),
      ...(mark.note ? { note: mark.note } : {}),
    });
    return { result, text, ok, ...(code ? { code } : {}) };
  }

  /** Attach a note to the last recorded step. */
  function note(text: string): void {
    const last = steps.at(-1);
    if (last) last.note = last.note ? `${last.note}; ${text}` : text;
  }

  /** Poll an expression in the page at `url` over DevTools (not timed, not a tool call). */
  async function settled<T>(url: string, expression: string, done: (v: T) => boolean, timeoutMs = 3000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await cdp.evaluate<T>(url, expression).catch(() => undefined as T);
      if (done(value) || Date.now() > deadline) return value;
      await sleep(100);
    }
  }

  /** Run one scenario: record its steps, then summarise them with the verified outcome. */
  async function scenario(
    name: string,
    fixture: string,
    body: (s: (stepName: string, tool: string, args?: Record<string, unknown>, mark?: { workaround?: Workaround; note?: string }) => Promise<Outcome>) => Promise<{ achieved: boolean; detail?: string }>,
  ): Promise<void> {
    const started = performance.now();
    const first = steps.length;
    let outcome: { achieved: boolean; detail?: string };
    try {
      outcome = await body((stepName, tool, args, mark) => step(name, stepName, tool, args, mark));
    } catch (err) {
      outcome = { achieved: false, detail: `scenario threw: ${(err as Error).message}` };
    }
    const own = steps.slice(first);
    summaries.push({
      scenario: name,
      fixture,
      achieved: outcome.achieved,
      steps: own.length,
      failedSteps: own.filter((s) => !s.ok).length,
      jsSteps: own.filter((s) => s.workaround === "js").length,
      waitSteps: own.filter((s) => s.workaround === "sleep").length,
      fixedWaitMs: own.reduce((n, s) => n + (s.workaround === "sleep" ? (s.waitMs ?? 0) : 0), 0),
      toolMs: own.reduce((n, s) => n + s.ms, 0),
      wallMs: Math.round(performance.now() - started),
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    });
  }

  /** Open a fixture in a new tab; returns its tab id (undefined if tab_create failed). */
  async function open(s: Parameters<Parameters<typeof scenario>[2]>[0], url: string): Promise<number | undefined> {
    const created = await s("open the page", "tab_create", { url });
    return created.ok ? (JSON.parse(created.text).tab?.id as number) : undefined;
  }

  async function closeTab(tabId: number | undefined): Promise<void> {
    if (tabId !== undefined) await client.callTool({ name: "tab_close", arguments: { tabId } }).catch(() => undefined);
  }

  beforeAll(async () => {
    fixtures = await startFixtureServer();
    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=1000,700", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    cdp = await CdpClient.connect(browser.profileDir);
    await cdp.approveSites([fixtures.origin, fixtures.crossOrigin]);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_BROWSER_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "bench", version: "0" });
    await client.connect(transport);
    // Warm up: the first call connects the server to the extension.
    const status = textOf((await client.callTool({ name: "status", arguments: {} })) as CallToolResult);
    expect(JSON.parse(status).connected, `${status}\n${serverStderr}`).toBe(true);
  });

  afterAll(async () => {
    report();
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await fixtures?.close();
  });

  it("a: stale refs on a list that re-renders every 2 s", async () => {
    const url = fixtures.url("spa-rerender.html");
    await scenario("stale-refs", "spa-rerender.html", async (s) => {
      const tabId = await open(s, url);
      const tree = (await s("read the list", "read_page", { filter: "interactive" })).text;
      // The agent thinks for a moment; meanwhile the list re-renders.
      await sleep(2100);
      const first = await s("click Open Reminder (old ref)", "click", { ref: refIn(tree, "button", "Open Reminder") });
      if (first.ok) note("ref survived the re-render");
      else {
        const fresh = (await s("read the list again", "read_page", { filter: "interactive" })).text;
        await s("click Open Reminder (fresh ref)", "click", { ref: refIn(fresh, "button", "Open Reminder") });
      }
      const opened = await settled<string[]>(url, "state.opened", (v) => v?.length > 0);
      await closeTab(tabId);
      return { achieved: opened?.[0] === "Reminder", detail: `opened ${JSON.stringify(opened)}` };
    });
  });

  it("b: results that arrive 1.5 s after a click", async () => {
    const url = fixtures.url("delayed-results.html");
    await scenario("delayed-results", "delayed-results.html", async (s) => {
      const tabId = await open(s, url);
      const tree = (await s("find the button", "read_page", { filter: "interactive" })).text;
      await s("click Load results", "click", { ref: refIn(tree, "button", "Load results") });
      const early = await s("read the results right away", "get_text");
      note(early.text.includes("Result 3") ? "results already there" : "not loaded yet");
      // Nothing to wait on today but a fixed delay.
      await s("wait for the fetch", "wait", { ms: 2000 }, { workaround: "sleep" });
      const after = await s("read the results", "get_text");
      const loaded = await settled<boolean>(url, "state.loaded", (v) => v === true, 0);
      await closeTab(tabId);
      return { achieved: loaded && after.text.includes("Result 3"), detail: `get_text has Result 3: ${after.text.includes("Result 3")}` };
    });
  });

  it("c: two cards with a Delete button each", async () => {
    const url = fixtures.url("duplicate-buttons.html");
    await scenario("container-disambiguation", "duplicate-buttons.html", async (s) => {
      const tabId = await open(s, url);
      await s("read the cards", "read_page");
      const found = await s("find the Delete buttons", "find", { query: "Delete", role: "button" });
      if (found.ok) {
        const matches = JSON.parse(found.text).matches as Array<{ line: string }>;
        note(`${matches.length} identical matches, no container in the result`);
      }
      // find can't say which card a button is in; agents fall back to js.
      await s("click Beta's Delete via js", "js", {
        code: `[...document.querySelectorAll("article")].find((a) => a.textContent.includes("Beta project")).querySelector("button:last-of-type").click()`,
      }, { workaround: "js" });
      const deleted = await settled<string[]>(url, "state.deleted", (v) => v?.length > 0);
      await closeTab(tabId);
      return { achieved: JSON.stringify(deleted) === '["Beta"]', detail: `deleted ${JSON.stringify(deleted)}` };
    });
  });

  it("d: a form with text, select, checkbox, radio and contenteditable", async () => {
    const url = fixtures.url("form.html");
    await scenario("form-fill", "form.html", async (s) => {
      const tabId = await open(s, url);
      const tree = (await s("read the form", "read_page", { filter: "interactive" })).text;
      await s("set Full name", "form_input", { ref: refIn(tree, "textbox", "Full name"), value: "Ada Lovelace" });
      await s("set Country", "form_input", { ref: refIn(tree, "combobox", "Country"), value: "Japan" });
      await s("tick newsletter", "form_input", { ref: refIn(tree, "checkbox", "Send me the newsletter"), value: true });
      await s("pick Pro", "form_input", { ref: refIn(tree, "radio", "Pro"), value: true });
      const bio = refIn(tree, "textbox", "Bio");
      const set = await s("set Bio (contenteditable)", "form_input", { ref: bio, value: "Mathematician" });
      if (!set.ok) await s("type Bio instead", "type", { ref: bio, text: "Mathematician" });
      await s("click Save profile", "click", { ref: refIn(tree, "button", "Save profile") });
      const submitted = await settled<Record<string, unknown> | null>(url, "state.submitted", (v) => !!v);
      await closeTab(tabId);
      const want = { name: "Ada Lovelace", country: "jp", newsletter: true, plan: "pro", bio: "Mathematician" };
      return { achieved: JSON.stringify(submitted) === JSON.stringify(want), detail: `submitted ${JSON.stringify(submitted)}` };
    });
  });

  it("e: a button that opens window.confirm", async () => {
    const url = fixtures.url("confirm.html");
    await scenario("confirm-dialog", "confirm.html", async (s) => {
      const tabId = await open(s, url);
      const tree = (await s("find the button", "read_page", { filter: "interactive" })).text;
      const clicked = await s("click Delete account", "click", { ref: refIn(tree, "button", "Delete account") });
      if (/"dialog"/.test(clicked.text)) note("result reports the confirm");
      await s("accept the confirm", "dialog", { action: "accept" });
      const status = await settled<string>(url, "document.getElementById('status').textContent", (v) => v === "Account deleted");
      await closeTab(tabId);
      return { achieved: status === "Account deleted", detail: `status ${JSON.stringify(status)}` };
    });
  });

  it("f: a link that opens a new tab", async () => {
    const url = fixtures.url("new-tab.html");
    const target = fixtures.url("new-tab-target.html");
    await scenario("new-tab", "new-tab.html", async (s) => {
      const tabId = await open(s, url);
      const tree = (await s("find the link", "read_page", { filter: "interactive" })).text;
      const clicked = await s("click Open the report", "click", { ref: refIn(tree, "link", "Open the report") });
      if (!/new-tab-target/.test(clicked.text)) note("result doesn't mention the new tab");
      let newTab: number | undefined;
      for (let attempt = 0; attempt < 5 && newTab === undefined; attempt++) {
        if (attempt > 0) await s("wait for the tab to appear", "wait", { ms: 500 }, { workaround: "sleep" });
        const listed = await s("list the tabs", "tabs_list");
        if (!listed.ok) continue;
        const tabs = JSON.parse(listed.text) as { tabs?: Array<{ id: number; url: string }> } | Array<{ id: number; url: string }>;
        const all = Array.isArray(tabs) ? tabs : (tabs.tabs ?? []);
        newTab = all.find((t) => t.url === target)?.id;
      }
      let text = "";
      if (newTab !== undefined) {
        await s("switch to the new tab", "tab_select", { tabId: newTab });
        text = (await s("read the report", "get_text", { tabId: newTab })).text;
      } else note("new tab never showed up in tabs_list");
      await closeTab(newTab);
      await closeTab(tabId);
      return { achieved: text.includes("Revenue grew 12%"), detail: newTab === undefined ? "new tab not found" : undefined };
    });
  });

  it("g: a page that never goes network-idle", async () => {
    const url = fixtures.url("spinner.html");
    await scenario("never-idle", "spinner.html", async (s) => {
      const tabId = await open(s, url);
      const tree = (await s("read the page", "read_page", { filter: "interactive" })).text;
      await s("click Ping", "click", { ref: refIn(tree, "button", "Ping") });
      await s("screenshot", "screenshot", { format: "jpeg" });
      await s("reload", "navigate", { action: "reload" });
      const fresh = (await s("read again after reload", "read_page", { filter: "interactive" })).text;
      await s("click Ping again", "click", { ref: refIn(fresh, "button", "Ping") });
      const pings = await settled<number>(url, "state.pings", (v) => v === 1);
      await closeTab(tabId);
      return { achieved: pings === 1, detail: `pings after reload ${pings}` };
    });
  });

  it("h: same-origin and cross-origin iframes", async () => {
    const url = fixtures.url("iframe.html");
    await scenario("iframes", "iframe.html", async (s) => {
      const tabId = await open(s, url);
      // Let both frames load (not timed: today there's no tool for it, see note).
      await settled<boolean>(url, "document.getElementById('same').contentDocument?.readyState === 'complete'", (v) => v === true);
      await sleep(500);
      const tree = (await s("read the page", "read_page", { filter: "interactive" })).text;
      const notExpanded = /frame\(s\) not expanded/.test(tree);
      if (notExpanded) note("cross-origin frame not expanded");
      await s("type the email (same-origin)", "type", { ref: refIn(tree, "textbox", "Email"), text: "ada@example.com" });
      await s("click Subscribe (same-origin)", "click", { ref: refIn(tree, "button", "Subscribe") });
      // The cross-origin frame has no refs: locate it with js, then click by coordinates.
      const shot = await s("screenshot for coordinates", "screenshot", { format: "jpeg" });
      const meta = shot.ok ? (JSON.parse(textOf({ content: shot.result.content.slice(1) } as CallToolResult)) as { scale?: number }) : {};
      const rect = await s("locate the cross-origin frame via js", "js", {
        code: `(() => { const r = document.getElementById("cross").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`,
      }, { workaround: "js" });
      if (rect.ok) {
        const box = JSON.parse(JSON.parse(rect.text).output) as { x: number; y: number; w: number; h: number };
        const scale = meta.scale ?? 1;
        // Subscribe sits right of the email field near the top-left of the frame.
        await s("click the email field in the cross-origin frame", "click", {
          x: Math.round((box.x + 120) * scale),
          y: Math.round((box.y + 20) * scale),
        });
        await s("type the email (cross-origin)", "type", { text: "grace@example.com" });
        await s("press Tab to Subscribe, then Enter", "key", { keys: "Tab Enter" });
      }
      const events = await settled<Array<{ frame: string; email: string }>>(url, "state.frameEvents", (v) => v?.length >= 2);
      await closeTab(tabId);
      const same = events?.some((e) => e.frame === "same" && e.email === "ada@example.com");
      const cross = events?.some((e) => e.frame === "cross" && e.email === "grace@example.com");
      return { achieved: !!same && !!cross, detail: `frame events ${JSON.stringify(events)}` };
    });
  });

  function report(): void {
    const pad = (v: unknown, n: number) => String(v ?? "").slice(0, n).padEnd(n);
    const lines: string[] = [];
    lines.push(`${pad("scenario", 25)} ${pad("step", 44)} ${pad("tool", 11)} ${"ms".padStart(6)}  ok  ${pad("code", 15)} ${pad("mark", 5)} note`);
    for (const st of steps) {
      lines.push(
        `${pad(st.scenario, 25)} ${pad(st.step, 44)} ${pad(st.tool, 11)} ${String(st.ms).padStart(6)}  ${st.ok ? "✓ " : "✗ "}  ${pad(st.code, 15)} ${pad(st.workaround, 5)} ${st.note ?? ""}`,
      );
    }
    lines.push("");
    lines.push(`${pad("scenario", 25)} achieved  steps  failed  js  waits  fixedWaitMs  toolMs  wallMs`);
    for (const sm of summaries) {
      lines.push(
        `${pad(sm.scenario, 25)} ${pad(sm.achieved ? "yes" : "NO", 8)}  ${String(sm.steps).padStart(5)}  ${String(sm.failedSteps).padStart(6)}  ${String(sm.jsSteps).padStart(2)}  ${String(sm.waitSteps).padStart(5)}  ${String(sm.fixedWaitMs).padStart(11)}  ${String(sm.toolMs).padStart(6)}  ${String(sm.wallMs).padStart(6)}`,
      );
    }
    const total = {
      scenarios: summaries.length,
      achieved: summaries.filter((sm) => sm.achieved).length,
      steps: steps.length,
      failedSteps: steps.filter((st) => !st.ok).length,
      jsSteps: steps.filter((st) => st.workaround === "js").length,
      waitSteps: steps.filter((st) => st.workaround === "sleep").length,
      fixedWaitMs: summaries.reduce((n, sm) => n + sm.fixedWaitMs, 0),
      toolMs: summaries.reduce((n, sm) => n + sm.toolMs, 0),
      wallMs: summaries.reduce((n, sm) => n + sm.wallMs, 0),
    };
    lines.push(
      `${pad("TOTAL", 25)} ${pad(`${total.achieved}/${total.scenarios}`, 8)}  ${String(total.steps).padStart(5)}  ${String(total.failedSteps).padStart(6)}  ${String(total.jsSteps).padStart(2)}  ${String(total.waitSteps).padStart(5)}  ${String(total.fixedWaitMs).padStart(11)}  ${String(total.toolMs).padStart(6)}  ${String(total.wallMs).padStart(6)}`,
    );
    for (const sm of summaries.filter((x) => !x.achieved)) lines.push(`not achieved: ${sm.scenario}: ${sm.detail ?? ""}`);

    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const dir = join(repoRoot, "bench/results");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${process.env.BENCH_RESULTS_NAME ?? date}.json`);
    const git = (args: string[]) => {
      try {
        return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
      } catch {
        return undefined;
      }
    };
    let chromeVersion: string | undefined;
    try {
      chromeVersion = execFileSync(chromePath, ["--version"], { encoding: "utf8" }).trim();
    } catch {
      chromeVersion = undefined;
    }
    const record = {
      date: now.toISOString(),
      commit: git(["rev-parse", "HEAD"]),
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
      browser: "chrome",
      chromeVersion,
      node: process.version,
      totals: total,
      scenarios: summaries,
      steps,
    };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    lines.push(`\nwrote ${file}`);
    process.stdout.write(`\n${lines.join("\n")}\n`);
  }
});
