// Console and network capture: buffering, filtering, redaction, navigation,
// and the read_console / read_network handlers over a fake debugger.
import { describe, expect, it } from "vitest";
import { ErrorCodes, MethodError } from "@hermes-browser-control/shared";
import { DebuggerSessions, type DebuggeeLike, type DebuggerApi, type DetachListener, type EventListener } from "../src/debugger.js";
import {
  DevtoolsCapture,
  REDACTED,
  Ring,
  consoleArgsText,
  redactBody,
  redactHeaders,
  redactUrl,
  statusFilter,
} from "../src/devtools-capture.js";
import { DevtoolsReader } from "../src/devtools.js";

const TAB = 4;

class FakeDebugger implements DebuggerApi {
  readonly commands: Array<[string, unknown]> = [];
  responses: Record<string, (params: any) => unknown> = {};
  private readonly detachListeners = new Set<DetachListener>();
  private readonly eventListeners = new Set<EventListener>();
  onDetach = {
    addListener: (cb: DetachListener) => void this.detachListeners.add(cb),
    removeListener: (cb: DetachListener) => void this.detachListeners.delete(cb),
  };
  onEvent = {
    addListener: (cb: EventListener) => void this.eventListeners.add(cb),
    removeListener: (cb: EventListener) => void this.eventListeners.delete(cb),
  };
  async attach(): Promise<void> {}
  async detach(): Promise<void> {}
  async sendCommand(_t: DebuggeeLike, method: string, params?: object): Promise<unknown> {
    this.commands.push([method, params]);
    const respond = this.responses[method];
    return respond ? respond(params) : {};
  }
  emit(method: string, params: object, tabId = TAB): void {
    for (const l of this.eventListeners) l({ tabId }, method, params);
  }
}

function setup() {
  const api = new FakeDebugger();
  const capture = new DevtoolsCapture({ consoleSize: 5, networkSize: 3 });
  const sessions = new DebuggerSessions(api, {
    pageEvents: true,
    enableCommands: [{ method: "Network.enable" }, { method: "Log.enable" }],
    onCdpEvent: (tabId, method, params) => capture.onEvent(tabId, method, params),
  });
  const tabs = { resolveTab: async (id: unknown) => ({ id: (id as number | undefined) ?? TAB, url: "https://app.test/" }) };
  const reader = new DevtoolsReader(tabs, sessions, capture);
  return { api, capture, sessions, reader };
}

const str = (value: string) => ({ type: "string", value });
const log = (type: string, text: string, at = 1000, url = "https://app.test/main.js", line = 9) => ({
  type,
  args: [str(text)],
  timestamp: at,
  stackTrace: { callFrames: [{ url, lineNumber: line, columnNumber: 0 }] },
});

let nextId = 0;
function request(api: FakeDebugger, url: string, opts: { method?: string; status?: number; type?: string; fail?: string; mime?: string; postData?: string } = {}) {
  const requestId = `r${++nextId}`;
  api.emit("Network.requestWillBeSent", {
    requestId,
    loaderId: "L1",
    type: opts.type ?? "Fetch",
    timestamp: 10,
    wallTime: 1_700_000_000,
    request: { url, method: opts.method ?? "GET", headers: { Authorization: "Bearer abc", Accept: "*/*" }, ...(opts.postData ? { postData: opts.postData, hasPostData: true } : {}) },
  });
  if (opts.fail) {
    api.emit("Network.loadingFailed", { requestId, timestamp: 10.5, errorText: opts.fail, type: opts.type ?? "Fetch" });
  } else if (opts.status !== undefined) {
    api.emit("Network.responseReceived", {
      requestId,
      type: opts.type ?? "Fetch",
      response: { status: opts.status, statusText: "X", mimeType: opts.mime ?? "application/json", headers: { "Set-Cookie": "s=1", "Content-Type": "application/json" } },
    });
    api.emit("Network.loadingFinished", { requestId, timestamp: 10.25, encodedDataLength: 321 });
  }
  return requestId;
}

describe("redaction", () => {
  it("redacts credential headers and keeps the rest", () => {
    expect(
      redactHeaders({ Authorization: "Bearer x", cookie: "a=1", "Set-Cookie": "b=2", "X-Api-Key": "k", "X-CSRF-Token": "t", Accept: "*/*" }),
    ).toEqual({ Authorization: REDACTED, cookie: REDACTED, "Set-Cookie": REDACTED, "X-Api-Key": REDACTED, "X-CSRF-Token": REDACTED, Accept: "*/*" });
  });

  it("redacts token-like query parameters, userinfo and fragment tokens", () => {
    expect(redactUrl("https://a.test/cb?access_token=abc&page=2&api_key=k&q=hello")).toBe(
      `https://a.test/cb?access_token=${REDACTED}&page=2&api_key=${REDACTED}&q=hello`,
    );
    expect(redactUrl("https://user:pw@a.test/x")).toBe(`https://${REDACTED}@a.test/x`);
    expect(redactUrl("https://a.test/#id_token=xyz&state=1")).toBe(`https://a.test/#id_token=${REDACTED}&state=1`);
    expect(redactUrl("https://s3.test/f?X-Amz-Signature=s&X-Amz-Credential=c&v=1")).toBe(
      `https://s3.test/f?X-Amz-Signature=${REDACTED}&X-Amz-Credential=${REDACTED}&v=1`,
    );
    expect(redactUrl("https://a.test/plain?x=1")).toBe("https://a.test/plain?x=1");
    expect(redactUrl("data:text/plain,hi")).toBe("data:text/plain,hi");
  });

  it("redacts secret fields in form and JSON bodies", () => {
    expect(redactBody("user=bob&password=hunter2&remember=1")).toBe(`user=bob&password=${REDACTED}&remember=1`);
    expect(redactBody('{"user":"bob","password":"hunter2","nested":{"refresh_token":"r"},"n":1}')).toBe(
      `{"user":"bob","password":"${REDACTED}","nested":{"refresh_token":"${REDACTED}"},"n":1}`,
    );
  });
});

describe("console text", () => {
  it("applies format specifiers and renders objects from their preview", () => {
    expect(consoleArgsText([str("%s has %d items%c!"), str("cart"), { type: "number", value: 3.7 }, str("color: red")])).toBe(
      "cart has 3 items!",
    );
    expect(
      consoleArgsText([
        str("state"),
        { type: "object", preview: { type: "object", description: "Object", properties: [{ name: "a", type: "number", value: "1" }, { name: "b", type: "string", value: "x" }] } },
        { type: "object", subtype: "array", preview: { type: "object", subtype: "array", description: "Array(2)", properties: [{ name: "0", type: "number", value: "1" }, { name: "1", type: "number", value: "2" }] } },
        { type: "object", subtype: "null", value: null },
        { type: "undefined" },
      ]),
    ).toBe('state {a: 1, b: "x"} [1, 2] null undefined');
  });
});

describe("Ring", () => {
  it("keeps the newest items and counts what it dropped", () => {
    const ring = new Ring<number>(2);
    for (const n of [1, 2, 3, 4]) ring.push(n);
    expect(ring.items).toEqual([3, 4]);
    expect(ring.dropped).toBe(2);
    ring.clear();
    expect([ring.items, ring.dropped]).toEqual([[], 0]);
  });
});

describe("statusFilter", () => {
  const e = (status?: number, state: "done" | "failed" = "done") => ({ requestId: "x", at: 0, method: "GET", url: "", state, status });
  it("understands codes, classes, error and failed", () => {
    expect(statusFilter("404")!(e(404))).toBe(true);
    expect(statusFilter("4xx")!(e(404))).toBe(true);
    expect(statusFilter("4XX")!(e(500))).toBe(false);
    expect(statusFilter("error")!(e(500))).toBe(true);
    expect(statusFilter("error")!(e(undefined, "failed"))).toBe(true);
    expect(statusFilter("error")!(e(200))).toBe(false);
    expect(statusFilter("failed")!(e(500))).toBe(false);
    expect(statusFilter("teapot")).toBeUndefined();
  });
});

describe("read_console", () => {
  it("enables Network and Log on attach, and Runtime only on the first read", async () => {
    const { api, sessions, reader } = setup();
    await sessions.send(TAB, "Runtime.evaluate");
    const methods = () => api.commands.map(([m]) => m);
    expect(methods()).toEqual(expect.arrayContaining(["Page.enable", "Network.enable", "Log.enable"]));
    expect(methods()).not.toContain("Runtime.enable");
    await reader.console({});
    await reader.console({});
    expect(methods().filter((m) => m === "Runtime.enable")).toHaveLength(1);
  });

  it("captures console calls, exceptions and browser messages, filtered by level and pattern", async () => {
    const { api, reader } = setup();
    api.emit("Runtime.consoleAPICalled", log("log", "booting"));
    api.emit("Runtime.consoleAPICalled", log("debug", "verbose detail"));
    api.emit("Runtime.consoleAPICalled", log("warning", "deprecated thing", 1001));
    api.emit("Runtime.exceptionThrown", {
      timestamp: 1002,
      exceptionDetails: { text: "Uncaught", url: "https://app.test/app.js", lineNumber: 41, exception: { type: "object", subtype: "error", description: "TypeError: x is undefined\n    at f (app.js:42)" } },
    });
    api.emit("Log.entryAdded", {
      entry: { source: "network", level: "error", text: "Failed to load resource: the server responded with a status of 500", timestamp: 1003, url: "https://app.test/api/items?token=s3cret" },
    });

    const all = await reader.console({});
    expect(all.matched).toBe(5);
    expect(all.entries.map((e) => [e.level, e.kind])).toEqual([
      ["log", "console"],
      ["debug", "console"],
      ["warning", "console"],
      ["error", "exception"],
      ["error", "browser"],
    ]);
    expect(all.entries[0]!.source).toBe("https://app.test/main.js:10");
    expect(all.entries[3]!.text).toBe("Uncaught TypeError: x is undefined\n    at f (app.js:42)");
    expect(all.entries[3]!.source).toBe("https://app.test/app.js:42");
    expect(all.entries[4]!.source).toBe(`https://app.test/api/items?token=${REDACTED}`);

    const errors = await reader.console({ level: "error" });
    expect(errors.entries.map((e) => e.kind)).toEqual(["exception", "browser"]);
    const info = await reader.console({ level: "info" });
    expect(info.entries.map((e) => e.level)).toEqual(["log", "warning", "error", "error"]);
    expect((await reader.console({ pattern: "TYPEERROR|deprecated" })).matched).toBe(2);
    // Pattern also matches the source.
    expect((await reader.console({ pattern: "app\\.js" })).matched).toBe(1);
    const newest = await reader.console({ limit: 2 });
    expect([newest.matched, newest.entries.map((e) => e.kind)]).toEqual([5, ["exception", "browser"]]);
  });

  it("keeps messages in time order when replays arrive out of order", () => {
    const capture = new DevtoolsCapture();
    capture.onEvent(TAB, "Log.entryAdded", { entry: { level: "error", text: "late", timestamp: 30 } });
    capture.onEvent(TAB, "Runtime.consoleAPICalled", log("log", "first", 10));
    capture.onEvent(TAB, "Runtime.consoleAPICalled", log("log", "second", 20));
    expect(capture.state(TAB).console.items.map((e) => e.text)).toEqual(["first", "second", "late"]);
  });

  it("truncates long messages, drops the oldest past the buffer size, and clears on request", async () => {
    const { api, reader } = setup();
    api.emit("Runtime.consoleAPICalled", log("log", "x".repeat(5000)));
    const long = (await reader.console({})).entries[0]!.text;
    expect(long.length).toBeLessThan(1100);
    expect(long).toMatch(/… \(4000 more chars\)$/);
    for (let i = 0; i < 7; i++) api.emit("Runtime.consoleAPICalled", log("log", `m${i}`));
    const full = await reader.console({ clear: true });
    expect(full.entries.map((e) => e.text)).toEqual(["m2", "m3", "m4", "m5", "m6"]);
    expect(full.dropped).toBe(3);
    expect(full.captureNote).toMatch(/3 older ones were dropped/);
    expect(full.cleared).toBe(true);
    expect((await reader.console({})).entries).toEqual([]);
  });

  it("rejects bad arguments before touching the page", async () => {
    const { api, reader } = setup();
    for (const params of [{ pattern: "(" }, { level: "fatal" }, { limit: 0 }, { limit: 5000 }]) {
      const err = await reader.console(params).catch((e: unknown) => e);
      expect(err, JSON.stringify(params)).toBeInstanceOf(MethodError);
      expect((err as MethodError).code).toBe(ErrorCodes.InvalidParams);
    }
    expect(api.commands).toEqual([]);
  });
});

describe("read_network", () => {
  it("lists requests with status, type, duration and size, redacted, and filters them", async () => {
    const { api, reader } = setup();
    request(api, "https://app.test/api/items?token=abc", { status: 200 });
    request(api, "https://app.test/api/save", { method: "POST", status: 500, postData: "name=x&password=p" });
    request(api, "https://cdn.test/x.js", { type: "Script", fail: "net::ERR_NAME_NOT_RESOLVED" });

    const all = await reader.network({});
    expect(all.entries).toHaveLength(3);
    expect(all.entries[0]).toEqual({
      requestId: expect.any(String),
      at: 1_700_000_000_000,
      method: "GET",
      url: `https://app.test/api/items?token=${REDACTED}`,
      state: "done",
      status: 200,
      statusText: "X",
      type: "Fetch",
      mimeType: "application/json",
      durationMs: 250,
      size: 321,
    });
    expect(all.entries[2]).toMatchObject({ state: "failed", error: "net::ERR_NAME_NOT_RESOLVED", type: "Script", durationMs: 500 });
    // Headers and bodies only with bodyFor.
    expect(all.entries[1]).not.toHaveProperty("requestHeaders");
    expect(all.captureNote).toMatch(/after this page loaded.*reload/);

    expect((await reader.network({ status: "5xx" })).entries.map((e) => e.status)).toEqual([500]);
    expect((await reader.network({ status: "error" })).matched).toBe(2);
    expect((await reader.network({ method: "post" })).matched).toBe(1);
    expect((await reader.network({ resourceType: "script" })).matched).toBe(1);
    expect((await reader.network({ urlPattern: "API/" })).matched).toBe(2);
    expect((await reader.network({ limit: 1 })).entries[0]!.url).toBe("https://cdn.test/x.js");
  });

  it("drops the oldest requests past the buffer size and clears on request", async () => {
    const { api, reader } = setup();
    for (let i = 0; i < 5; i++) request(api, `https://app.test/${i}`, { status: 200 });
    const r = await reader.network({ clear: true });
    expect(r.entries.map((e) => e.url)).toEqual(["https://app.test/2", "https://app.test/3", "https://app.test/4"]);
    expect(r.dropped).toBe(2);
    expect(r.cleared).toBe(true);
    expect((await reader.network({})).entries).toEqual([]);
  });

  it("returns headers and the text body for bodyFor, redacted and capped", async () => {
    const { api, reader } = setup();
    const id = request(api, "https://app.test/api/save", { method: "POST", status: 500, postData: '{"user":"bob","password":"p"}' });
    api.responses["Network.getResponseBody"] = () => ({ body: `{"error":"boom"}${" ".repeat(30_000)}`, base64Encoded: false });
    const r = await reader.network({ bodyFor: id });
    expect(r.entries).toEqual([]);
    const d = r.detail!;
    expect(d.requestHeaders).toEqual({ Authorization: REDACTED, Accept: "*/*" });
    expect(d.responseHeaders).toEqual({ "Set-Cookie": REDACTED, "Content-Type": "application/json" });
    expect(d.requestBody).toBe(`{"user":"bob","password":"${REDACTED}"}`);
    expect(d.responseBody!.startsWith('{"error":"boom"}')).toBe(true);
    expect(d.responseBody!.length).toBeLessThan(20_100);
    expect(d.bodyNote).toMatch(/cut at 20000/);
    expect(api.commands).toContainEqual(["Network.getResponseBody", { requestId: id }]);
  });

  it("omits binary bodies and explains missing ones", async () => {
    const { api, reader } = setup();
    const image = request(api, "https://app.test/a.png", { status: 200, type: "Image", mime: "image/png" });
    api.responses["Network.getResponseBody"] = () => ({ body: "iVBORw0KGgo=", base64Encoded: true });
    const img = (await reader.network({ bodyFor: image })).detail!;
    expect(img.responseBody).toBeUndefined();
    expect(img.bodyNote).toMatch(/^Binary body \(image\/png, 9 bytes\) omitted/);

    const json = request(api, "https://app.test/b.json", { status: 200 });
    api.responses["Network.getResponseBody"] = () => ({ body: btoa('{"ok":true}'), base64Encoded: true });
    expect((await reader.network({ bodyFor: json })).detail!.responseBody).toBe('{"ok":true}');

    const failed = request(api, "https://app.test/c", { fail: "net::ERR_FAILED" });
    expect((await reader.network({ bodyFor: failed })).detail!.bodyNote).toMatch(/failed \(net::ERR_FAILED\)/);

    const err = await reader.network({ bodyFor: "nope" }).catch((e: unknown) => e);
    expect((err as MethodError).code).toBe(ErrorCodes.InvalidParams);
    expect((err as MethodError).next).toMatch(/read_network without bodyFor/);
  });

  it("follows redirects as separate entries", async () => {
    const { api, reader } = setup();
    api.emit("Network.requestWillBeSent", { requestId: "R", type: "Document", timestamp: 1, wallTime: 1, request: { url: "http://app.test/", method: "GET", headers: {} } });
    api.emit("Network.requestWillBeSent", {
      requestId: "R",
      type: "Document",
      timestamp: 1.1,
      wallTime: 1.1,
      request: { url: "https://app.test/", method: "GET", headers: {} },
      redirectResponse: { status: 301, statusText: "Moved", headers: {} },
    });
    const r = await reader.network({});
    expect(r.entries.map((e) => [e.url, e.status, e.redirectedTo])).toEqual([
      ["http://app.test/", 301, "https://app.test/"],
      ["https://app.test/", undefined, undefined],
    ]);
  });

  it("rejects bad filters", async () => {
    const { reader } = setup();
    for (const params of [{ urlPattern: "[" }, { status: "teapot" }, { method: "G E T" }, { bodyFor: "" }]) {
      const err = await reader.network(params).catch((e: unknown) => e);
      expect((err as MethodError).code, JSON.stringify(params)).toBe(ErrorCodes.InvalidParams);
    }
  });
});

describe("navigation", () => {
  it("clears both buffers when the top frame goes to another origin, keeping the new document's requests", () => {
    const capture = new DevtoolsCapture();
    capture.state(TAB);
    capture.setOrigin(TAB, "https://a.test/page");
    capture.onEvent(TAB, "Runtime.consoleAPICalled", log("log", "old"));
    capture.onEvent(TAB, "Network.requestWillBeSent", { requestId: "1", loaderId: "A", request: { url: "https://a.test/x", method: "GET" } });
    // Same origin: kept.
    capture.onEvent(TAB, "Page.frameNavigated", { frame: { id: "F", url: "https://a.test/other", loaderId: "A2" } });
    expect(capture.state(TAB).console.items).toHaveLength(1);
    // A child frame of another origin: ignored.
    capture.onEvent(TAB, "Page.frameNavigated", { frame: { id: "C", parentId: "F", url: "https://ads.test/", loaderId: "Z" } });
    expect(capture.state(TAB).console.items).toHaveLength(1);
    // Cross-origin top frame: cleared, except the new document's own request.
    capture.onEvent(TAB, "Network.requestWillBeSent", { requestId: "2", loaderId: "B", type: "Document", request: { url: "https://b.test/", method: "GET" } });
    capture.onEvent(TAB, "Page.frameNavigated", { frame: { id: "F", url: "https://b.test/", loaderId: "B" } });
    const s = capture.state(TAB);
    expect(s.console.items).toEqual([]);
    expect(s.network.items.map((r) => r.requestId)).toEqual(["2"]);
    expect(s.requests.has("1")).toBe(false);
    expect(s.sawNavigation).toBe(true);
  });

  it("drops the capture note once a navigation was captured from the start", async () => {
    const { api, reader } = setup();
    api.emit("Page.frameNavigated", { frame: { id: "F", url: "https://app.test/", loaderId: "L" } });
    expect((await reader.network({})).captureNote).toBeUndefined();
  });
});
