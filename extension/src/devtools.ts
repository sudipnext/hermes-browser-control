// read_console and read_network in Chrome: validate the arguments, read the
// tab's capture buffers (devtools-capture.ts), and fetch a response body
// over CDP for bodyFor.
import {
  CONSOLE_BUFFER_SIZE,
  CONSOLE_LEVELS,
  DEFAULT_LOG_LIMIT,
  ErrorCodes,
  MethodError,
  NETWORK_BODY_MAX_CHARS,
  NETWORK_BUFFER_SIZE,
  type CaptureInfo,
  type ConsoleLevel,
  type NetworkDetail,
  type ReadConsoleParams,
  type ReadConsoleResult,
  type ReadNetworkParams,
  type ReadNetworkResult,
} from "@hermes-browser-control/shared";
import type { DebuggerSessions } from "./debugger.js";
import {
  atLeast,
  compilePattern,
  newest,
  redactBody,
  statusFilter,
  summary,
  truncate,
  type CapturedRequest,
  type DevtoolsCapture,
  type TabCaptureState,
} from "./devtools-capture.js";

export interface DevtoolsTabs {
  resolveTab(tabId: unknown): Promise<{ id?: number; url?: string }>;
}

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

function parseLimit(limit: unknown, max: number): number {
  if (limit === undefined) return DEFAULT_LOG_LIMIT;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > max) {
    throw invalid(`limit must be an integer from 1 to ${max}`);
  }
  return limit as number;
}

function parsePattern(pattern: unknown, name: string): RegExp | undefined {
  if (pattern === undefined || pattern === "") return undefined;
  if (typeof pattern !== "string") throw invalid(`${name} must be a string`);
  const re = compilePattern(pattern, name);
  if (typeof re === "string") throw invalid(re);
  return re;
}

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/** Mime types whose bodies are text. */
const TEXT_MIME = /^text\/|json|javascript|ecmascript|xml|html|css|svg|x-www-form-urlencoded|graphql|csv|yaml/i;

function decodeBase64Text(data: string): string {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export class DevtoolsReader {
  /** Tabs whose session has Runtime enabled (console API calls and exceptions flow). */
  private readonly runtimeOn = new Set<number>();

  constructor(
    private readonly tabs: DevtoolsTabs,
    private readonly sessions: DebuggerSessions,
    private readonly capture: DevtoolsCapture,
  ) {}

  /** The session ended: Runtime has to be enabled again on the next one. */
  forget(tabId: number): void {
    this.runtimeOn.delete(tabId);
  }

  private info(tabId: number, url: string, s: TabCaptureState, matched: number, buffered: number, dropped: number): CaptureInfo {
    return { tabId, url, matched, buffered, dropped, captureStartedAt: s.startedAt };
  }

  async console(params: unknown): Promise<ReadConsoleResult> {
    const p = (params ?? {}) as ReadConsoleParams;
    const pattern = parsePattern(p.pattern, "pattern");
    if (p.level !== undefined && !CONSOLE_LEVELS.includes(p.level)) {
      throw invalid(`level must be one of ${CONSOLE_LEVELS.join(", ")}`);
    }
    const level: ConsoleLevel = p.level ?? "debug";
    const limit = parseLimit(p.limit, CONSOLE_BUFFER_SIZE);
    const tab = await this.tabs.resolveTab(p.tabId);
    const tabId = tab.id!;
    // Console API calls and uncaught exceptions need Runtime, which pages can
    // notice, so it is only turned on once the agent asks for the console.
    // Chrome then replays the messages the page logged before.
    if (!this.runtimeOn.has(tabId)) {
      await this.sessions.send(tabId, "Runtime.enable");
      this.runtimeOn.add(tabId);
    }
    const s = this.capture.state(tabId);
    const matches = s.console.items.filter(
      (e) => atLeast(e.level, level) && (!pattern || pattern.test(e.text) || (e.source !== undefined && pattern.test(e.source))),
    );
    const result: ReadConsoleResult = {
      ...this.info(tabId, tab.url ?? "", s, matches.length, s.console.items.length, s.console.dropped),
      entries: newest(matches, limit),
    };
    if (s.console.dropped > 0) {
      result.captureNote = `The buffer keeps the last ${CONSOLE_BUFFER_SIZE} messages; ${s.console.dropped} older ones were dropped.`;
    }
    if (p.clear === true) {
      this.capture.clearConsole(tabId);
      result.cleared = true;
    }
    return result;
  }

  async network(params: unknown): Promise<ReadNetworkResult> {
    const p = (params ?? {}) as ReadNetworkParams;
    const urlPattern = parsePattern(p.urlPattern, "urlPattern");
    if (p.method !== undefined && (typeof p.method !== "string" || !/^[A-Za-z]+$/.test(p.method))) {
      throw invalid('method must be an HTTP method such as "GET" or "POST"');
    }
    let byStatus: ((r: CapturedRequest) => boolean) | undefined;
    if (p.status !== undefined) {
      byStatus = typeof p.status === "string" || typeof p.status === "number" ? statusFilter(String(p.status)) : undefined;
      if (!byStatus) throw invalid('status must be a code such as "404", a class such as "4xx", "error" or "failed"');
    }
    if (p.resourceType !== undefined && typeof p.resourceType !== "string") throw invalid("resourceType must be a string");
    if (p.bodyFor !== undefined && (typeof p.bodyFor !== "string" || p.bodyFor === "")) {
      throw invalid("bodyFor must be a requestId from read_network");
    }
    const limit = parseLimit(p.limit, NETWORK_BUFFER_SIZE);
    const tab = await this.tabs.resolveTab(p.tabId);
    const tabId = tab.id!;
    const s = this.capture.state(tabId);
    const base = (matched: number) => this.info(tabId, tab.url ?? "", s, matched, s.network.items.length, s.network.dropped);

    if (p.bodyFor !== undefined) {
      const request = s.requests.get(p.bodyFor);
      if (!request) {
        throw new MethodError(
          ErrorCodes.InvalidParams,
          `no request ${p.bodyFor} in tab ${tabId}'s capture (it was cleared, pushed out, or belongs to another tab)`,
          undefined,
          { next: "Call read_network without bodyFor for the current requestIds." },
        );
      }
      return { ...base(1), entries: [], detail: await this.detail(tabId, request) };
    }

    const method = p.method?.toUpperCase();
    const type = p.resourceType?.toLowerCase();
    const matches = s.network.items.filter(
      (r) =>
        (!urlPattern || urlPattern.test(r.url)) &&
        (!method || r.method.toUpperCase() === method) &&
        (!type || r.type?.toLowerCase() === type) &&
        (!byStatus || byStatus(r)),
    );
    const result: ReadNetworkResult = { ...base(matches.length), entries: newest(matches, limit).map(summary) };
    const notes: string[] = [];
    if (!s.sawNavigation) {
      notes.push(
        `Network capture started at ${clock(s.startedAt)} UTC, after this page loaded, so earlier requests are ` +
          'missing. To see everything from the start, reload with navigate (action "reload") and read again.',
      );
    }
    if (s.network.dropped > 0) {
      notes.push(`The buffer keeps the last ${NETWORK_BUFFER_SIZE} requests; ${s.network.dropped} older ones were dropped.`);
    }
    if (notes.length > 0) result.captureNote = notes.join(" ");
    if (p.clear === true) {
      this.capture.clearNetwork(tabId);
      result.cleared = true;
    }
    return result;
  }

  private async detail(tabId: number, r: CapturedRequest): Promise<NetworkDetail> {
    const detail: NetworkDetail = {
      ...summary(r),
      requestHeaders: r.requestHeaders,
      ...(r.responseHeaders ? { responseHeaders: r.responseHeaders } : {}),
    };
    let requestBody = r.requestBody;
    if (requestBody === undefined && r.hasPostData) {
      requestBody = await this.sessions
        .send<{ postData: string }>(tabId, "Network.getRequestPostData", { requestId: r.requestId })
        .then((x) => x.postData)
        .catch(() => undefined);
    }
    if (requestBody !== undefined) detail.requestBody = truncate(redactBody(requestBody), NETWORK_BODY_MAX_CHARS);

    if (r.redirectedTo !== undefined) {
      detail.bodyNote = "A redirect has no body; read the request it redirected to (same requestId, later entry).";
    } else if (r.state === "pending") {
      detail.bodyNote = "The response hasn't finished loading yet; read it again in a moment.";
    } else if (r.state === "failed") {
      detail.bodyNote = `The request failed (${r.error ?? "no response"}), so there is no body.`;
    } else {
      try {
        const body = await this.sessions.send<{ body: string; base64Encoded: boolean }>(tabId, "Network.getResponseBody", {
          requestId: r.requestId,
        });
        const textual = r.mimeType === undefined || TEXT_MIME.test(r.mimeType);
        if (body.base64Encoded && !textual) {
          detail.bodyNote = `Binary body (${r.mimeType}, ${Math.floor((body.body.length * 3) / 4)} bytes) omitted.`;
        } else {
          const text = body.base64Encoded ? decodeBase64Text(body.body) : body.body;
          detail.responseBody = truncate(text, NETWORK_BODY_MAX_CHARS);
          if (text.length > NETWORK_BODY_MAX_CHARS) detail.bodyNote = `Body cut at ${NETWORK_BODY_MAX_CHARS} characters.`;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        detail.bodyNote = `Chrome no longer has the body (${message.replace(/^Network\.getResponseBody failed: /, "")}).`;
      }
    }
    return detail;
  }
}
