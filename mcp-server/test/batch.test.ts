// batch through the MCP tool: step args are checked against each tool's own
// schema before anything goes to the extension, and the result renders as
// one line per step plus one effects report.
import { duplexPair, type Duplex } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorCodes, LineDecoder, Methods, encodeLine, isRequest, type BatchResult, type Request } from "@hermes-browser-control/shared";
import { batchHeadline, renderBatch, stepSummary } from "../src/batch-text.js";
import { SocketBridge } from "../src/bridge.js";
import { createMcpServer } from "../src/server.js";
import { checkBatchSteps } from "../src/tools.js";

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup(reply: (req: Request) => unknown) {
  const received: Request[] = [];
  const connect = async (): Promise<Duplex> => {
    const [client, server] = duplexPair();
    const decoder = new LineDecoder();
    server.on("data", (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        if (!isRequest(message)) continue;
        received.push(message);
        server.write(encodeLine({ id: message.id, result: reply(message) }));
      }
    });
    return client;
  };
  const bridge = new SocketBridge({ socketPath: "/fake.sock", connect });
  const server = createMcpServer(bridge);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
    bridge.close();
  });
  const call = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: "batch", arguments: args })) as CallToolResult;
  return { call, received };
}

const texts = (r: CallToolResult) => r.content.map((c) => (c.type === "text" ? c.text : ""));

describe("checkBatchSteps", () => {
  it("accepts each step tool with its own args and maps it to its method", () => {
    const out = checkBatchSteps([
      { tool: "form_input", args: { target: { label: "Email" }, value: "a@b.c" } },
      { tool: "type", args: { text: "hi", ref: "e4" } },
      { tool: "key", args: { keys: "Tab" } },
      { tool: "click", args: { x: 10, y: 20 } },
      { tool: "mouse_move", args: { ref: "e2" } },
      { tool: "scroll", args: { x: 100, y: 100, deltaY: 300 } },
      { tool: "navigate", args: { url: "example.com" } },
      { tool: "wait_for", args: { text: "Saved", timeoutMs: 2000 } },
      { tool: "tab_select", args: { tabId: 4 } },
    ]);
    if ("problem" in out) throw new Error(out.problem);
    expect(out.steps.map((s) => s.method)).toEqual([
      Methods.FormInput,
      Methods.Type,
      Methods.Key,
      Methods.Click,
      Methods.MouseMove,
      Methods.Scroll,
      Methods.Navigate,
      Methods.WaitFor,
      Methods.TabSelect,
    ]);
    expect(out.steps[0]).toEqual({ tool: "form_input", method: Methods.FormInput, params: { target: { label: "Email" }, value: "a@b.c" } });
    expect(out.replyMs).toBeGreaterThan(2000);
  });

  it.each([
    [[{ tool: "js", args: {} }], /^step 1 \(js\): a batch step is one of click, type/],
    [[{ tool: "click", args: { ref: "e1" } }, { tool: "type", args: {} }], /^step 2 \(type\): text: /],
    [[{ tool: "click", args: { ref: "e1", x: 1, y: 2 } }], /^step 1 \(click\): pass only one of x\/y, ref or target/],
    [[{ tool: "click", args: {} }], /^step 1 \(click\): /],
    [[{ tool: "click", args: { ref: "e1", report: "full" } }], /^step 1 \(click\): report is set once on the batch/],
    [[{ tool: "click", args: { ref: "e1", bogus: 1 } }], /^step 1 \(click\): .*bogus/i],
    [[{ tool: "form_input", args: { value: "x" } }], /^step 1 \(form_input\): pass either ref or target/],
    [[{ tool: "scroll", args: {} }], /^step 1 \(scroll\): pass a non-zero deltaX or deltaY/],
    [[{ tool: "navigate", args: {} }], /^step 1 \(navigate\): pass exactly one of url or action/],
    [[{ tool: "wait_for", args: {} }], /^step 1 \(wait_for\): /],
    [[{ tool: "tab_select", args: {} }], /^step 1 \(tab_select\): tabId: /],
  ])("refuses %j", (steps, problem) => {
    const out = checkBatchSteps(steps as Array<{ tool: string; args?: Record<string, unknown> }>);
    expect("problem" in out && out.problem).toMatch(problem);
  });
});

describe("batch tool", () => {
  it("sends nothing to the browser when a step is invalid", async () => {
    const t = await setup(() => ({}));
    const result = await t.call({ steps: [{ tool: "click", args: { ref: "e1" } }, { tool: "type", args: { ref: "e2" } }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/^Step 2 \(type\): text: .*No step ran\. Next: .*\[invalid_params\]$/s);
    expect(t.received).toEqual([]);
  });

  it("caps a batch at 20 steps", async () => {
    const t = await setup(() => ({}));
    const steps = Array.from({ length: 21 }, () => ({ tool: "key", args: { keys: "Tab" } }));
    const result = await t.call({ steps });
    expect(result.isError).toBe(true);
    expect(t.received).toEqual([]);
  });

  it("sends the checked steps and renders a line per step plus one effects report", async () => {
    const outcome: BatchResult = {
      tabId: 3,
      ran: 2,
      total: 3,
      stopped: { step: 2, reason: "dialog", dialog: { tabId: 3, type: "confirm", message: "Delete it?", url: "https://a.test/" } },
      steps: [
        { step: 1, tool: "form_input", status: "ok", tabId: 3, result: { ref: "e5", role: "textbox", name: "Email", value: "a@b.c" } },
        {
          step: 2,
          tool: "click",
          status: "ok",
          tabId: 3,
          result: { ref: "e9", role: "button", name: "Delete" },
          dialog: { tabId: 3, type: "confirm", message: "Delete it?", url: "https://a.test/" },
        },
        { step: 3, tool: "key", status: "skipped" },
      ],
      effects: { dialog: { type: "confirm", message: "Delete it?" } },
    };
    const t = await setup(() => outcome);
    const result = await t.call({
      tabId: 3,
      steps: [
        { tool: "form_input", args: { ref: "e5", value: "a@b.c" } },
        { tool: "click", args: { ref: "e9" } },
        { tool: "key", args: { keys: "Enter" } },
      ],
    });
    expect(t.received).toHaveLength(1);
    expect(t.received[0]).toMatchObject({
      method: Methods.Batch,
      params: {
        tabId: 3,
        steps: [
          { tool: "form_input", method: Methods.FormInput, params: { ref: "e5", value: "a@b.c" } },
          { tool: "click", method: Methods.Click, params: { ref: "e9" } },
          { tool: "key", method: Methods.Key, params: { keys: "Enter" } },
        ],
      },
    });
    expect(result.isError).toBeUndefined();
    const [steps, effects] = texts(result);
    expect(steps!.split("\n")).toEqual([
      'Batch on tab 3: stopped after step 2 of 3: it opened a JavaScript confirm "Delete it?"; step 3 skipped. Handle it with the dialog tool, then continue from step 3.',
      '1. form_input: ok, e5 textbox "Email", value "a@b.c"',
      '2. click: ok, e9 button "Delete"; opened a JavaScript confirm "Delete it?"',
      "3. key: skipped",
    ]);
    expect(effects).toMatch(/^Effects/);
    expect(effects).toMatch(/confirm/);
  });

  it("marks the result as an error when a step failed, with that step's error and next step", async () => {
    const t = await setup(
      (): BatchResult => ({
        tabId: 1,
        ran: 2,
        total: 3,
        stopped: { step: 2, reason: "error" },
        steps: [
          { step: 1, tool: "type", status: "ok", result: {} },
          {
            step: 2,
            tool: "click",
            status: "error",
            error: { code: ErrorCodes.StaleRef, message: "element e4 is no longer in the page", next: "Call find to get a fresh ref." },
          },
          { step: 3, tool: "click", status: "skipped" },
        ],
      }),
    );
    const result = await t.call({ steps: [{ tool: "type", args: { text: "x" } }, { tool: "click", args: { ref: "e4" } }, { tool: "click", args: { ref: "e5" } }] });
    expect(result.isError).toBe(true);
    const lines = texts(result)[0]!.split("\n");
    expect(lines[0]).toBe(
      "Batch on tab 1: step 2 of 3 failed; step 3 skipped. step 1 took effect. Fix that step (see its error), then continue from step 2 without repeating the earlier ones.",
    );
    expect(lines[2]).toMatch(/^2\. click: error\. Element e4 is no longer in the page\. .*Next: Call find to get a fresh ref\. \[stale_ref\]$/);
    expect(texts(result)).toHaveLength(1);
  });
});

describe("batch text", () => {
  it("summarizes each kind of step result", () => {
    expect(stepSummary("navigate", { tab: { id: 1, url: "https://a.test/", title: "A" } })).toBe('https://a.test/, "A"');
    expect(stepSummary("tab_select", { id: 4, url: "https://b.test/", title: "B" })).toBe('tab 4, https://b.test/, "B"');
    expect(stepSummary("wait_for", { matched: ["text \"Saved\""], elapsedMs: 120 })).toBe('matched text "Saved", after 120 ms');
    expect(stepSummary("click", { x: 10.4, y: 20, settled: { reason: "quiet", waitedMs: 40 } })).toBe("at (10, 20), settled quiet after 40 ms");
    expect(stepSummary("form_input", { ref: "e2", role: "checkbox", name: "Terms", checked: true })).toBe('e2 checkbox "Terms", checked');
  });

  it("tells the agent Firefox already answered a dialog", () => {
    expect(
      batchHeadline({
        tabId: 5,
        ran: 1,
        total: 2,
        stopped: { step: 1, reason: "dialog", dialog: { tabId: 5, type: "confirm", message: "Sure?", url: "https://a.test/", answered: "dismissed" } },
        steps: [],
      }),
    ).toBe(
      'Batch on tab 5: stopped after step 1 of 2: it opened a JavaScript confirm "Sure?" (Firefox answered it at once: dismissed); step 2 skipped. The page isn\'t blocked. If that answer is wrong, set the right one with the dialog tool and redo step 1; otherwise continue from step 2.',
    );
  });

  it("says when every step ran, and when a navigation stopped the batch", () => {
    expect(batchHeadline({ tabId: 2, ran: 3, total: 3, steps: [] })).toBe("Batch on tab 2: all 3 steps ran.");
    expect(
      batchHeadline({
        tabId: 2,
        ran: 1,
        total: 3,
        stopped: { step: 1, reason: "navigation", from: "https://a.test/form", to: "https://a.test/done" },
        steps: [],
      }),
    ).toBe(
      "Batch on tab 2: stopped after step 1 of 3: the tab navigated from https://a.test/form to https://a.test/done; steps 2-3 skipped (they were meant for the page before). Check the new page before continuing; pass stopOnNavigation: false when a step is expected to navigate.",
    );
    expect(renderBatch({ tabId: 2, ran: 1, total: 1, steps: [{ step: 1, tool: "key", status: "ok", result: {} }] }).text).toBe(
      "Batch on tab 2: all 1 steps ran.\n1. key: ok",
    );
  });
});
