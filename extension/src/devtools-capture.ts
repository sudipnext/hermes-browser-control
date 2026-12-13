// Console and network capture for read_console and read_network (Chrome).
//
// DebuggerSessions hands every CDP event here. Each tab gets two ring
// buffers (console messages, requests) that start when Hermes attaches and
// are cleared when the tab's top frame commits a page of another origin.
// Everything here is pure bookkeeping; DevtoolsReader (devtools.ts) talks to
// the page.
import {
  CONSOLE_BUFFER_SIZE,
  CONSOLE_TEXT_MAX_CHARS,
  NETWORK_BUFFER_SIZE,
  type ConsoleEntry,
  type ConsoleLevel,
  type NetworkEntry,
} from "@hermes-browser-control/shared";

// --- Redaction -------------------------------------------------------------------

export const REDACTED = "[redacted]";

const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "set-cookie2",
]);
const SECRET_HEADER_PATTERN = /token|secret|api-?key|password|session|csrf|xsrf|credential/i;

/** Query or body parameter names that obviously hold a secret. */
const SECRET_PARAM_PATTERN =
  /token|secret|passw(or)?d|^pwd$|api[-_]?key|^key$|^sig$|signature|credential|session|^sid$|^code$|^auth$|^authorization$/i;

export function isSecretHeader(name: string): boolean {
  return SECRET_HEADERS.has(name.toLowerCase()) || SECRET_HEADER_PATTERN.test(name);
}

export function isSecretParam(name: string): boolean {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // Keep it as is.
  }
  return SECRET_PARAM_PATTERN.test(decoded);
}

export function redactHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    out[name] = isSecretHeader(name) ? REDACTED : String(value);
  }
  return out;
}

/** name=value&... with secret values replaced, keeping everything else byte for byte. */
function redactParams(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      return isSecretParam(pair.slice(0, eq)) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
    })
    .join("&");
}

/** The URL with user:password@ and secret-looking query (and fragment) parameters redacted. */
export function redactUrl(url: string): string {
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*@)?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(url);
  if (!match) return url;
  const [, scheme, userinfo, rest, query, fragment] = match;
  let out = scheme! + (userinfo ? `${REDACTED}@` : "") + rest!;
  if (query) out += `?${redactParams(query.slice(1))}`;
  if (fragment) out += fragment.includes("=") ? `#${redactParams(fragment.slice(1))}` : fragment;
  return out;
}

const FORM_BODY = /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/;
const JSON_STRING_FIELD = /"((?:[^"\\]|\\.){1,100})"(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*)/g;

/** A request body with secret-looking form fields or JSON fields redacted. */
export function redactBody(body: string): string {
  if (FORM_BODY.test(body.trim())) return redactParams(body.trim());
  return body.replace(JSON_STRING_FIELD, (all, key: string, colon: string) =>
    isSecretParam(key) ? `"${key}"${colon}"${REDACTED}"` : all,
  );
}

// --- Console message text --------------------------------------------------------

interface PropertyPreview {
  name: string;
  type: string;
  value?: string;
  subtype?: string;
}

interface ObjectPreview {
  type: string;
  subtype?: string;
  description?: string;
  overflow?: boolean;
  properties?: PropertyPreview[];
}

export interface RemoteObjectLike {
  type: string;
  subtype?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  preview?: ObjectPreview;
}

function previewText(p: ObjectPreview): string {
  const props = p.properties ?? [];
  const value = (q: PropertyPreview) => (q.type === "string" ? JSON.stringify(q.value ?? "") : (q.value ?? q.type));
  const more = p.overflow ? ", …" : "";
  if (p.subtype === "array" || p.subtype === "typedarray") {
    return `${p.description && !/^Array\(/.test(p.description) ? `${p.description} ` : ""}[${props.map(value).join(", ")}${more}]`;
  }
  const body = `{${props.map((q) => `${q.name}: ${value(q)}`).join(", ")}${more}}`;
  return p.description && p.description !== "Object" ? `${p.description} ${body}` : body;
}

/** One console argument as text, roughly as DevTools shows it. */
export function remoteObjectText(o: RemoteObjectLike): string {
  switch (o.type) {
    case "string":
      return String(o.value ?? "");
    case "undefined":
      return "undefined";
    case "number":
    case "bigint":
    case "boolean":
      return o.unserializableValue ?? String(o.value);
    case "symbol":
    case "function":
      return o.description ?? o.type;
  }
  if (o.subtype === "null") return "null";
  if (o.subtype === "error" || o.subtype === "node" || o.subtype === "regexp" || o.subtype === "date") {
    return o.description ?? o.type;
  }
  if (o.preview) return previewText(o.preview);
  if ("value" in o && o.value !== undefined) {
    try {
      return JSON.stringify(o.value);
    } catch {
      // Fall through.
    }
  }
  return o.description ?? o.type;
}

/** console.log's arguments as one line: format specifiers in the first string are applied. */
export function consoleArgsText(args: RemoteObjectLike[]): string {
  if (args.length === 0) return "";
  const rest = [...args];
  let head = "";
  const first = rest[0]!;
  if (first.type === "string" && /%[sdifoOc]/.test(String(first.value))) {
    rest.shift();
    head = String(first.value).replace(/%([sdifoOc%])/g, (all, spec: string) => {
      if (spec === "%") return "%";
      const arg = rest.shift();
      if (!arg) return all;
      if (spec === "c") return "";
      if (spec === "d" || spec === "i") return arg.type === "number" ? String(Math.trunc(Number(arg.value))) : "NaN";
      if (spec === "f") return arg.type === "number" ? String(arg.value) : "NaN";
      return remoteObjectText(arg);
    });
  }
  const tail = rest.map(remoteObjectText);
  return [...(head ? [head] : []), ...tail].join(" ");
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length - max} more chars)` : text;
}

// --- Levels ----------------------------------------------------------------------

const LEVEL_RANK: Record<ConsoleLevel, number> = { debug: 0, log: 1, info: 1, warning: 2, error: 3 };

export function atLeast(level: ConsoleLevel, min: ConsoleLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[min];
}

/** Runtime.consoleAPICalled's type as a level. */
export function consoleTypeLevel(type: string): ConsoleLevel {
  switch (type) {
    case "error":
    case "assert":
      return "error";
    case "warning":
      return "warning";
    case "info":
      return "info";
    case "debug":
      return "debug";
    default:
      return "log";
  }
}

/** Log.entryAdded's level as ours. */
export function logEntryLevel(level: string): ConsoleLevel {
  if (level === "error" || level === "warning" || level === "info") return level;
  return "debug";
}

// --- Buffers -------------------------------------------------------------------

/** A ring buffer that counts what it pushed out. */
export class Ring<T> {
  items: T[] = [];
  dropped = 0;

  constructor(private readonly size: number) {}

  push(item: T): T | undefined {
    this.items.push(item);
    if (this.items.length <= this.size) return undefined;
    this.dropped++;
    return this.items.shift();
  }

  clear(): void {
    this.items = [];
    this.dropped = 0;
  }
}

/** A request as captured, with the parts only bodyFor shows. */
export interface CapturedRequest extends NetworkEntry {
  loaderId?: string;
  /** Monotonic start, CDP seconds (for the duration). */
  startTs?: number;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  hasPostData?: boolean;
}

export interface TabCaptureState {
  console: Ring<ConsoleEntry>;
  network: Ring<CapturedRequest>;
  /** requestId -> its latest entry. */
  requests: Map<string, CapturedRequest>;
  startedAt: number;
  /** The top frame committed a new document since capture started (so capture covers its whole load). */
  sawNavigation: boolean;
  /** Origin of the top frame's document, when known. */
  origin?: string;
}

interface StackLike {
  callFrames?: Array<{ url?: string; lineNumber?: number; columnNumber?: number }>;
}

function sourceOf(url: string | undefined, line: number | undefined): string | undefined {
  if (!url) return undefined;
  return line === undefined || line < 0 ? redactUrl(url) : `${redactUrl(url)}:${line + 1}`;
}

function stackSource(stack: StackLike | undefined): string | undefined {
  const top = stack?.callFrames?.find((f) => f.url);
  return top ? sourceOf(top.url, top.lineNumber) : undefined;
}

export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

export interface CaptureOptions {
  consoleSize?: number;
  networkSize?: number;
  now?: () => number;
}

/**
 * Per-tab console and network buffers fed by CDP events (Runtime, Log,
 * Network, Page.frameNavigated).
 */
export class DevtoolsCapture {
  private readonly tabs = new Map<number, TabCaptureState>();
  private readonly now: () => number;

  constructor(private readonly options: CaptureOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** Capture for this tab, starting it if needed. */
  state(tabId: number): TabCaptureState {
    let s = this.tabs.get(tabId);
    if (!s) {
      s = {
        console: new Ring(this.options.consoleSize ?? CONSOLE_BUFFER_SIZE),
        network: new Ring(this.options.networkSize ?? NETWORK_BUFFER_SIZE),
        requests: new Map(),
        startedAt: this.now(),
        sawNavigation: false,
      };
      this.tabs.set(tabId, s);
    }
    return s;
  }

  has(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  /** The tab's document origin at the time capture started (from chrome.tabs), unless an event set it already. */
  setOrigin(tabId: number, url: string | undefined): void {
    const s = this.tabs.get(tabId);
    if (s && s.origin === undefined && url) s.origin = originOf(url);
  }

  /** The session ended: drop everything for the tab. */
  forget(tabId: number): void {
    this.tabs.delete(tabId);
  }

  clearConsole(tabId: number): void {
    this.tabs.get(tabId)?.console.clear();
  }

  clearNetwork(tabId: number): void {
    const s = this.tabs.get(tabId);
    if (!s) return;
    s.network.clear();
    s.requests.clear();
  }

  /** Feed one CDP event. */
  onEvent(tabId: number, method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>;
    switch (method) {
      case "Runtime.consoleAPICalled":
        return this.addConsole(tabId, {
          at: typeof p.timestamp === "number" ? p.timestamp : this.now(),
          level: consoleTypeLevel(String(p.type)),
          kind: "console",
          text: consoleArgsText((p.args ?? []) as RemoteObjectLike[]),
          source: stackSource(p.stackTrace),
        });
      case "Runtime.exceptionThrown": {
        const d = (p.exceptionDetails ?? {}) as Record<string, any>;
        const description: string | undefined = d.exception?.description ?? (d.exception ? remoteObjectText(d.exception) : undefined);
        const lead: string = d.text ?? "Uncaught";
        const text = description ? (description.startsWith(lead) ? description : `${lead} ${description}`) : lead;
        return this.addConsole(tabId, {
          at: typeof p.timestamp === "number" ? p.timestamp : this.now(),
          level: "error",
          kind: "exception",
          text,
          source: sourceOf(d.url, d.lineNumber) ?? stackSource(d.stackTrace),
        });
      }
      case "Log.entryAdded": {
        const e = (p.entry ?? {}) as Record<string, any>;
        return this.addConsole(tabId, {
          at: typeof e.timestamp === "number" ? e.timestamp : this.now(),
          level: logEntryLevel(String(e.level)),
          kind: "browser",
          text: String(e.text ?? ""),
          source: sourceOf(e.url, e.lineNumber) ?? stackSource(e.stackTrace),
        });
      }
      case "Page.frameNavigated":
        return this.navigated(tabId, p.frame ?? {});
      case "Network.requestWillBeSent":
        return this.requestStarted(tabId, p);
      case "Network.responseReceived": {
        const r = this.tabs.get(tabId)?.requests.get(p.requestId);
        if (!r) return;
        const res = (p.response ?? {}) as Record<string, any>;
        r.status = res.status;
        if (res.statusText) r.statusText = res.statusText;
        if (res.mimeType) r.mimeType = res.mimeType;
        if (p.type) r.type = p.type;
        r.responseHeaders = redactHeaders(res.headers);
        return;
      }
      case "Network.loadingFinished": {
        const r = this.tabs.get(tabId)?.requests.get(p.requestId);
        if (!r) return;
        r.state = "done";
        if (typeof p.encodedDataLength === "number") r.size = p.encodedDataLength;
        this.finish(r, p.timestamp);
        return;
      }
      case "Network.loadingFailed": {
        const r = this.tabs.get(tabId)?.requests.get(p.requestId);
        if (!r) return;
        r.state = "failed";
        r.error = p.blockedReason ? `blocked: ${p.blockedReason}` : p.canceled ? "canceled" : String(p.errorText ?? "failed");
        if (p.type) r.type = p.type;
        this.finish(r, p.timestamp);
        return;
      }
    }
  }

  private finish(r: CapturedRequest, ts: unknown): void {
    if (typeof ts === "number" && r.startTs !== undefined) r.durationMs = Math.max(0, Math.round((ts - r.startTs) * 1000));
  }

  private addConsole(tabId: number, entry: ConsoleEntry): void {
    entry.text = truncate(entry.text, CONSOLE_TEXT_MAX_CHARS);
    if (entry.source === undefined) delete entry.source;
    const ring = this.state(tabId).console;
    ring.push(entry);
    // Replays (Runtime.enable, Log.enable) arrive per domain, not in time
    // order: keep the buffer sorted by time.
    const items = ring.items;
    for (let i = items.length - 1; i > 0 && items[i - 1]!.at > items[i]!.at; i--) {
      [items[i - 1], items[i]] = [items[i]!, items[i - 1]!];
    }
  }

  private navigated(tabId: number, frame: Record<string, any>): void {
    if (frame.parentId) return;
    const s = this.state(tabId);
    const origin = originOf(String(frame.url ?? ""));
    if (s.origin !== undefined && s.origin !== origin) {
      // Another site: what the old one logged or loaded is noise now. Keep
      // the new document's own requests (they started before it committed).
      s.console.clear();
      const keep = s.network.items.filter((r) => frame.loaderId && r.loaderId === frame.loaderId);
      s.network.clear();
      s.requests.clear();
      for (const r of keep) {
        s.network.push(r);
        s.requests.set(r.requestId, r);
      }
      s.startedAt = this.now();
    }
    s.origin = origin;
    s.sawNavigation = true;
  }

  private requestStarted(tabId: number, p: Record<string, any>): void {
    const s = this.state(tabId);
    const req = (p.request ?? {}) as Record<string, any>;
    const previous = s.requests.get(p.requestId);
    if (previous && p.redirectResponse) {
      previous.status = p.redirectResponse.status;
      if (p.redirectResponse.statusText) previous.statusText = p.redirectResponse.statusText;
      previous.responseHeaders = redactHeaders(p.redirectResponse.headers);
      previous.state = "done";
      previous.redirectedTo = redactUrl(String(req.url ?? ""));
      this.finish(previous, p.timestamp);
    }
    const entry: CapturedRequest = {
      requestId: String(p.requestId),
      at: typeof p.wallTime === "number" ? Math.round(p.wallTime * 1000) : this.now(),
      method: String(req.method ?? "GET"),
      url: redactUrl(String(req.url ?? "")),
      state: "pending",
      requestHeaders: redactHeaders(req.headers),
      ...(p.type ? { type: String(p.type) } : {}),
      ...(typeof p.timestamp === "number" ? { startTs: p.timestamp } : {}),
      ...(p.loaderId ? { loaderId: String(p.loaderId) } : {}),
      ...(typeof req.postData === "string" ? { requestBody: req.postData } : {}),
      ...(req.hasPostData ? { hasPostData: true } : {}),
    };
    s.requests.set(entry.requestId, entry);
    const evicted = s.network.push(entry);
    if (evicted && s.requests.get(evicted.requestId) === evicted) s.requests.delete(evicted.requestId);
  }
}

// --- Filters ---------------------------------------------------------------------

/** A case-insensitive RegExp from the agent's pattern, or an error message. */
export function compilePattern(pattern: string, what: string): RegExp | string {
  try {
    return new RegExp(pattern, "i");
  } catch (err) {
    return `${what} is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** A status filter ("404", "4xx", "error", "failed") as a predicate, or undefined if it isn't one. */
export function statusFilter(spec: string): ((r: NetworkEntry) => boolean) | undefined {
  const s = spec.trim().toLowerCase();
  if (s === "failed") return (r) => r.state === "failed";
  if (s === "error") return (r) => r.state === "failed" || (r.status !== undefined && r.status >= 400);
  if (/^[1-5]xx$/.test(s)) {
    const base = Number(s[0]) * 100;
    return (r) => r.status !== undefined && r.status >= base && r.status < base + 100;
  }
  if (/^\d{3}$/.test(s)) return (r) => r.status === Number(s);
  return undefined;
}

/** The newest `limit` items, oldest first. */
export function newest<T>(items: T[], limit: number): T[] {
  return items.slice(Math.max(0, items.length - limit));
}

/** A request without the parts only bodyFor returns. */
export function summary(r: CapturedRequest): NetworkEntry {
  const { loaderId: _l, startTs: _s, requestHeaders: _q, responseHeaders: _r, requestBody: _b, hasPostData: _h, ...entry } = r;
  return entry;
}
