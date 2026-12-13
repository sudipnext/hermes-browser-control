import { describe, expect, it } from "vitest";
import { ErrorCodes, MethodError } from "@hermes-browser-control/shared";
import type { DebuggerSessions } from "../src/debugger.js";
import { JS_GUARD_KEY, PageScripts, parseEvaluateParams, readOnlyRefusal, writeHint } from "../src/scripting.js";

type Reply = (method: string, params: Record<string, unknown>) => unknown;

/** PageScripts over a fake CDP session that records commands. */
function scripts(reply: Reply) {
  const sent: Array<[string, Record<string, unknown>]> = [];
  const sessions = {
    async send(_tabId: number, method: string, params: Record<string, unknown> = {}) {
      sent.push([method, params]);
      const value = reply(method, params);
      if (value instanceof Error) throw value;
      return value;
    },
  } as unknown as DebuggerSessions;
  const page = new PageScripts({ resolveTab: async () => ({ id: 7 }) }, sessions);
  return { page, sent };
}

/** A tab whose guard reports `report` and whose code returns `value`. */
function cdp(report: unknown, value: unknown = { type: "string", value: "ok" }): Reply {
  return (method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
    if (method === "Runtime.evaluate") {
      const expression = String(params.expression);
      if (expression.includes(".begin(")) return { result: { type: "boolean", value: true } };
      if (expression.includes(".end(")) return { result: { type: "object", value: report } };
      return { result: value };
    }
    return {};
  };
}

describe("js params", () => {
  it("defaults to read mode and rejects unknown modes", () => {
    expect(parseEvaluateParams({ code: "1" }).mode).toBe("read");
    expect(parseEvaluateParams({ code: "1", mode: "write" }).mode).toBe("write");
    expect(() => parseEvaluateParams({ code: "1", mode: "admin" as never })).toThrow(/mode must be "read" or "write"/);
  });
});

describe("js read mode in Chrome", () => {
  it("runs the code in the isolated world, after the guard, tagged with the call", async () => {
    const { page, sent } = scripts(cdp({ blocked: [], acted: [] }));
    const result = await page.evaluate({ code: "document.title" });
    expect(result).toEqual({ tabId: 7, type: "string", output: '"ok"', truncated: false, mode: "read" });
    const methods = sent.map(([m]) => m);
    expect(methods.slice(0, 2)).toEqual(["Page.getFrameTree", "Page.createIsolatedWorld"]);
    expect(sent[1]![1]).toMatchObject({ frameId: "F1", worldName: "hermes-js-read" });
    const evaluates = sent.filter(([m]) => m === "Runtime.evaluate").map(([, p]) => p);
    expect(evaluates).toHaveLength(3);
    for (const p of evaluates) expect(p.contextId).toBe(42);
    // begin installs persistently (true) in read mode.
    expect(evaluates[0]!.expression).toContain(`(${JSON.stringify(JS_GUARD_KEY)}, true)`);
    expect(evaluates[1]!.expression).toMatch(/^document\.title\n\/\/# sourceURL=hermes-js-\w+$/);
    expect(evaluates[1]!.userGesture).toBe(false);
    expect(evaluates[2]!.expression).toContain(".end(");
  });

  it("turns a refused change into js_read_only even if the code caught it", async () => {
    const { page } = scripts(cdp({ blocked: ["HTMLElement.click()"], acted: [] }));
    const err = await page.evaluate({ code: "try { b.click() } catch {}" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MethodError);
    expect(err).toMatchObject({
      code: ErrorCodes.JsReadOnly,
      message: "js is read-only by default: the script tried HTMLElement.click() and was stopped there",
    });
  });

  it("won't run read-mode code without the guard", async () => {
    const reply = cdp(null);
    const { page, sent } = scripts((m, p) =>
      String(p.expression ?? "").includes(".begin(") ? { result: { type: "boolean", value: false } } : reply(m, p),
    );
    await expect(page.evaluate({ code: "1" })).rejects.toThrow(/could not set up read-only js in tab 7; nothing ran/);
    expect(sent.filter(([m]) => m === "Runtime.evaluate")).toHaveLength(1);
  });
});

describe("js write mode in Chrome", () => {
  it("runs in the page's world with a user gesture and hints after a click", async () => {
    const { page, sent } = scripts(cdp({ blocked: [], acted: ["click", "dom"] }));
    const result = await page.evaluate({ code: "b.click()", mode: "write" });
    expect(result.mode).toBe("write");
    expect(result.hint).toMatch(/did page actions by hand \(click\)\. Next time use click with a target or ref/);
    expect(sent.map(([m]) => m)).not.toContain("Page.createIsolatedWorld");
    const evaluates = sent.filter(([m]) => m === "Runtime.evaluate").map(([, p]) => p);
    for (const p of evaluates) expect(p.contextId).toBeUndefined();
    expect(evaluates[0]!.expression).toContain(`(${JSON.stringify(JS_GUARD_KEY)}, false)`);
    expect(evaluates[1]!.userGesture).toBe(true);
  });

  it("still runs if the guard can't be set up", async () => {
    const reply = cdp(null);
    const { page } = scripts((m, p) =>
      String(p.expression ?? "").includes(".begin(") ? new Error("context gone") : reply(m, p),
    );
    const result = await page.evaluate({ code: "1", mode: "write" });
    expect(result).toMatchObject({ output: '"ok"', mode: "write" });
    expect(result.hint).toBeUndefined();
  });
});

describe("js messages", () => {
  it("names the tools for what write mode did by hand", () => {
    expect(writeHint({ blocked: [], acted: ["dom", "network"] })).toBeUndefined();
    expect(writeHint(undefined)).toBeUndefined();
    expect(writeHint({ blocked: [], acted: ["type", "submit", "navigate"] })).toBe(
      "The script did page actions by hand (type, submit, navigate). Next time use type or form_input, " +
        "click (on the submit button), navigate with a target or ref: they wait for the page to settle and report what changed.",
    );
  });

  it("lists up to five refused calls, and says when a navigation got away", () => {
    expect(readOnlyRefusal({ blocked: [], acted: [] })).toBeUndefined();
    const many = readOnlyRefusal({ blocked: ["a", "b", "c", "d", "e", "f"], acted: [] })!;
    expect(many.message).toBe("js is read-only by default: the script tried a, b, c, d, e, ... and was stopped there");
    const away = readOnlyRefusal({ blocked: ["navigating to /x"], acted: [], uncancelled: "navigating to /x" })!;
    expect(away.message).toMatch(/had already started and could not be stopped$/);
    expect(away.effect).toBe("partial");
  });
});
