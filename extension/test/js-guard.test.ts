/// <reference types="node" />
import { runInContext, createContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { guardBeginExpression, guardEndExpression, installJsGuard, jsTag, type JsGuardReport } from "../src/js-guard.js";

const KEY = "__guard";

/**
 * A realm with a fake fetch and XMLHttpRequest (no DOM): enough to check
 * which calls the guard stops, from which code, and that it lets go.
 */
function realm() {
  const sent: string[] = [];
  const context = createContext({ setTimeout, clearTimeout, sent });
  runInContext(
    `globalThis.fetch = function fetch(input, init) { sent.push((init && init.method) || "GET"); return "sent"; };
     globalThis.XMLHttpRequest = function XMLHttpRequest() {};
     XMLHttpRequest.prototype.open = function open(method) { sent.push("xhr " + method); };`,
    context,
  );
  const run = (code: string) => runInContext(code, context) as unknown;
  return {
    sent,
    run,
    install: (persistent: boolean) => run(`(${installJsGuard.toString()})(${JSON.stringify(KEY)}, ${persistent})`),
    begin: (id: string, mode: "read" | "write", persistent = false, ttl = 10_000) =>
      run(guardBeginExpression(KEY, persistent, id, mode, ttl)),
    end: (id: string) => run(guardEndExpression(KEY, id)) as JsGuardReport | null,
    /**
     * Run code tagged as call `id` (what the drivers do with the agent's
     * code). Vitest's source-map stack rewriting drops //# sourceURL, so the
     * tag is also the script's filename here.
     */
    agent: (id: string, code: string) => runInContext(code + jsTag(id), context, { filename: `hermes-js-${id}` }) as unknown,
  };
}

describe("js guard", () => {
  it("stops non-GET requests from the call's own code in read mode, and nothing is sent", () => {
    const r = realm();
    expect(r.begin("a1", "read")).toBe(true);
    expect(() => r.agent("a1", `fetch("/x", { method: "POST" })`)).toThrow(
      /js is read-only by default: fetch\(\) with method POST was blocked and nothing changed/,
    );
    expect(() => r.agent("a1", `new XMLHttpRequest().open("delete", "/x")`)).toThrow(/XMLHttpRequest\.open\(\) with method DELETE/);
    expect(r.agent("a1", `fetch("/x")`)).toBe("sent");
    expect(r.agent("a1", `fetch("/x", { method: "head" })`)).toBe("sent");
    expect(r.agent("a1", `fetch({ method: "GET", url: "/x" })`)).toBe("sent");
    expect(r.sent).toEqual(["GET", "head", "GET"]);
    expect(r.end("a1")).toEqual({ blocked: ["fetch() with method POST", "XMLHttpRequest.open() with method DELETE"], acted: [] });
  });

  it("leaves the page's own code alone while a call runs, and uninstalls after", () => {
    const r = realm();
    const original = r.run("fetch");
    r.begin("a2", "read");
    expect(r.run(`fetch("/page", { method: "POST" })`)).toBe("sent");
    // Code the call's code defined (a callback) still carries its tag.
    r.agent("a2", `globalThis.later = () => fetch("/later", { method: "PUT" })`);
    expect(() => r.run("later()")).toThrow(/method PUT/);
    r.end("a2");
    expect(r.run("fetch")).toBe(original);
    expect(r.run("XMLHttpRequest.prototype.open.name")).toBe("open");
    expect(r.run(`later()`)).toBe("sent");
    expect(r.sent).toEqual(["POST", "PUT"]);
  });

  it("keeps the patches while another call is live", () => {
    const r = realm();
    r.begin("b1", "read");
    r.begin("b2", "write");
    r.end("b1");
    expect(() => r.agent("b1", `fetch("/x", { method: "POST" })`)).not.toThrow();
    expect(r.agent("b2", `fetch("/x", { method: "POST" }), 1`)).toBe(1);
    r.end("b2");
    expect(r.run("fetch.toString()")).toMatch(/sent\.push/);
  });

  it("only notes what write mode did", () => {
    const r = realm();
    r.begin("w1", "write");
    expect(r.agent("w1", `fetch("/x", { method: "POST" })`)).toBe("sent");
    expect(r.end("w1")).toEqual({ blocked: [], acted: ["network"] });
  });

  it("refuses everything, tagged or not, in a persistent (isolated) world", () => {
    const r = realm();
    r.begin("p1", "read", true);
    expect(() => r.run(`fetch("/x", { method: "POST" })`)).toThrow(/read-only/);
    r.end("p1");
    // Still installed after the call: the world only runs the agent's code.
    expect(() => r.run(`fetch("/x", { method: "POST" })`)).toThrow(/read-only/);
    expect(r.sent).toEqual([]);
  });

  it("installs once per realm, under a key the page can't overwrite", () => {
    const r = realm();
    expect(r.install(false)).toBe(true);
    const first = r.run(KEY);
    expect(r.install(false)).toBe(true);
    expect(r.run(KEY)).toBe(first);
    r.run(`try { globalThis[${JSON.stringify(KEY)}] = null } catch {}`);
    expect(r.run(KEY)).toBe(first);
    expect(r.run(`Object.keys(globalThis).includes(${JSON.stringify(KEY)})`)).toBe(false);
  });

  it("lets go of a call whose end never comes", async () => {
    const r = realm();
    r.begin("t1", "read", false, 20);
    await new Promise((done) => setTimeout(done, 60));
    expect(r.agent("t1", `fetch("/x", { method: "POST" })`)).toBe("sent");
    expect(r.end("t1")).toEqual({ blocked: [], acted: [] });
  });

  it("reports nothing for an unknown call", () => {
    const r = realm();
    r.install(false);
    expect(r.end("nope")).toEqual({ blocked: [], acted: [] });
    expect(runInContext(guardEndExpression("__missing", "x"), createContext({}))).toBeNull();
  });
});
