// wait_for: wait until the page shows (or stops showing) something, instead
// of sleeping. The MCP server and the extension both parse the conditions
// here; the extension waits on page events (MutationObserver, navigation
// events, the DevTools Network domain) and polls only where none exist.
import { ErrorCodes, MethodError } from "./protocol.js";

export const DEFAULT_WAIT_FOR_TIMEOUT_MS = 10_000;
export const MAX_WAIT_FOR_TIMEOUT_MS = 60_000;
/** networkIdle: no relevant request in flight (Chrome) or finished (Firefox) for this long. */
export const NETWORK_IDLE_MS = 500;

export interface WaitForParams {
  tabId?: number;
  /** Visible text that must appear (case-insensitive, whitespace collapsed). */
  text?: string;
  /** Visible text that must be gone. */
  textGone?: string;
  /** CSS selector that must match a visible element. */
  selector?: string;
  /** CSS selector that must match no visible element. */
  selectorGone?: string;
  /** Element ref from read_page that must be visible. */
  ref?: string;
  /** Element ref from read_page that must be gone (removed or hidden). */
  refGone?: string;
  /** The tab's URL: a substring, a glob with * (whole URL), or /regex/flags. */
  url?: string;
  /** Substring of the page title (case-insensitive). */
  title?: string;
  /** No requests for NETWORK_IDLE_MS. */
  networkIdle?: boolean;
  /** Default 10000, at most 60000. */
  timeoutMs?: number;
}

export interface WaitForResult {
  tabId: number;
  /** One line per condition that held, e.g. 'text "Saved"'. */
  matched: string[];
  elapsedMs: number;
  url: string;
  title: string;
}

/** What a wait_timeout error carries in its data. */
export interface WaitTimeoutData {
  tabId: number;
  /** The conditions that still didn't hold. */
  pending: string[];
  url: string;
  title: string;
  /** Visible text near where the expected content would be (or the start of the page). */
  snippet: string;
}

/** A URL pattern compiled for the page: RegExp source and flags. */
export interface UrlPattern {
  /** As the agent wrote it. */
  raw: string;
  kind: "substring" | "glob" | "regex";
  source: string;
  flags: string;
}

/** The conditions, checked and normalised. Every given condition must hold at once. */
export interface WaitSpec {
  text?: string;
  textGone?: string;
  selector?: string;
  selectorGone?: string;
  ref?: string;
  refGone?: string;
  url?: UrlPattern;
  title?: string;
  networkIdle: boolean;
  timeoutMs: number;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

/**
 * "/path/" style regexes, globs with * matching the whole URL, else a
 * substring. `?` is not a wildcard: it starts every query string.
 */
export function parseUrlPattern(raw: string): UrlPattern {
  const re = /^\/(.+)\/([a-z]*)$/s.exec(raw);
  if (re) {
    const [, source, flags] = re as unknown as [string, string, string];
    try {
      new RegExp(source, flags);
    } catch (err) {
      throw invalid(`url ${raw} is not a valid regular expression: ${(err as Error).message}`);
    }
    return { raw, kind: "regex", source, flags };
  }
  if (raw.includes("*")) {
    const source = `^${raw.split("*").map(escapeRegExp).join(".*")}$`;
    return { raw, kind: "glob", source, flags: "" };
  }
  return { raw, kind: "substring", source: escapeRegExp(raw), flags: "" };
}

export function urlMatches(pattern: UrlPattern, url: string): boolean {
  return new RegExp(pattern.source, pattern.flags).test(url);
}

const REF = /^e\d+$/;

/** Check wait_for's params; throws invalid_params naming the problem. */
export function parseWaitFor(params: unknown): WaitSpec {
  const p = (params ?? {}) as Record<string, unknown>;
  const spec: WaitSpec = { networkIdle: false, timeoutMs: DEFAULT_WAIT_FOR_TIMEOUT_MS };
  for (const key of ["text", "textGone", "selector", "selectorGone", "title"] as const) {
    const v = p[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.trim() === "") throw invalid(`${key} must be a non-empty string`);
    spec[key] = key === "selector" || key === "selectorGone" ? v.trim() : v.replace(/\s+/g, " ").trim();
  }
  for (const key of ["ref", "refGone"] as const) {
    const v = p[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !REF.test(v)) throw invalid(`${key} must look like "e12" (from read_page or find)`);
    spec[key] = v;
  }
  if (spec.ref && spec.refGone) throw invalid("pass ref or refGone, not both");
  if (p.url !== undefined) {
    if (typeof p.url !== "string" || p.url === "") throw invalid("url must be a non-empty string");
    spec.url = parseUrlPattern(p.url);
  }
  if (p.networkIdle !== undefined && p.networkIdle !== false) {
    if (p.networkIdle !== true) throw invalid("networkIdle must be true (or left out)");
    spec.networkIdle = true;
  }
  if (p.timeoutMs !== undefined) {
    const t = p.timeoutMs;
    if (typeof t !== "number" || !Number.isFinite(t) || t <= 0 || t > MAX_WAIT_FOR_TIMEOUT_MS) {
      throw invalid(`timeoutMs must be between 1 and ${MAX_WAIT_FOR_TIMEOUT_MS}`);
    }
    spec.timeoutMs = Math.round(t);
  }
  if (describeConditions(spec).length === 0) {
    throw invalid("pass at least one condition: text, textGone, selector, selectorGone, ref, refGone, url, title or networkIdle");
  }
  return spec;
}

/** One short line per condition, for results and errors. */
export function describeConditions(spec: WaitSpec): string[] {
  const q = JSON.stringify;
  const out: string[] = [];
  if (spec.text !== undefined) out.push(`text ${q(spec.text)}`);
  if (spec.textGone !== undefined) out.push(`textGone ${q(spec.textGone)}`);
  if (spec.selector !== undefined) out.push(`selector ${q(spec.selector)}`);
  if (spec.selectorGone !== undefined) out.push(`selectorGone ${q(spec.selectorGone)}`);
  if (spec.ref !== undefined) out.push(`ref ${spec.ref}`);
  if (spec.refGone !== undefined) out.push(`refGone ${spec.refGone}`);
  if (spec.url !== undefined) out.push(`url ${q(spec.url.raw)}`);
  if (spec.title !== undefined) out.push(`title ${q(spec.title)}`);
  if (spec.networkIdle) out.push("networkIdle");
  return out;
}
