// What the Chrome (page-reader.ts) and Firefox (dom-driver.ts) readers share
// around refs: parameter checks for read_page and find, the read_page result
// with its caps, ref lookup with stale detection, and the wording of
// re-resolution notes and errors.
import {
  DEFAULT_READ_MAX_CHARS,
  ErrorCodes,
  MAX_READ_ELEMENTS,
  MAX_READ_MAX_CHARS,
  MethodError,
  type FindParams,
  type ReadPageFilter,
  type ReadPageParams,
  type ReadPageResult,
} from "@hermes-browser-control/shared";
import { NARROW_HINT, nodeForRef, renderSnapshot, type RefTarget, type Snapshot } from "./ax-tree.js";
import { describeRef, type RefEntry, type RefRegistry } from "./refs.js";

export const MAX_FIND_LIMIT = 100;
export const REF_PATTERN = /^e\d+$/;

function invalid(message: string, next?: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message, undefined, next ? { next } : {});
}

export function stale(message: string): MethodError {
  return new MethodError(ErrorCodes.StaleRef, message);
}

export function maxChars(value: unknown): number {
  if (value === undefined) return DEFAULT_READ_MAX_CHARS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > MAX_READ_MAX_CHARS) {
    throw invalid(`max_chars must be an integer from 100 to ${MAX_READ_MAX_CHARS}`);
  }
  return value;
}

export function checkRefFormat(ref: unknown, what = "ref"): asserts ref is string {
  if (typeof ref !== "string" || !REF_PATTERN.test(ref)) throw invalid(`${what} must look like "e12" (from read_page or find)`);
}

export interface ReadOptions {
  filter: ReadPageFilter;
  maxChars: number;
  root?: string;
  viewportOnly: boolean;
}

export function readOptions(params: ReadPageParams): ReadOptions {
  const filter: ReadPageFilter = params.filter ?? "all";
  if (filter !== "all" && filter !== "interactive") throw invalid('filter must be "interactive" or "all"');
  if (params.ref !== undefined) checkRefFormat(params.ref);
  if (params.viewportOnly !== undefined && typeof params.viewportOnly !== "boolean") {
    throw invalid("viewport_only must be true or false");
  }
  return {
    filter,
    maxChars: maxChars(params.maxChars),
    ...(params.ref !== undefined ? { root: params.ref } : {}),
    viewportOnly: params.viewportOnly === true,
  };
}

export function findOptions(params: FindParams): { query?: string; role?: string; limit: number } {
  if (params.query !== undefined && typeof params.query !== "string") throw invalid("query must be a string");
  if (params.role !== undefined && typeof params.role !== "string") throw invalid("role must be a string");
  if (!params.query?.trim() && !params.role?.trim()) throw invalid("pass a query, a role, or both");
  const limit = params.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FIND_LIMIT) {
    throw invalid(`limit must be an integer from 1 to ${MAX_FIND_LIMIT}`);
  }
  return { query: params.query, role: params.role, limit };
}

/** The live entry for a ref, or the stale_ref / invalid_params error that says why there is none. */
export function liveRef(registry: RefRegistry | undefined, tabId: number, ref: string): RefEntry {
  if (!registry || registry.document === null) {
    throw stale(`tab ${tabId} has no refs yet: there was no read_page or find on it since Hermes attached`);
  }
  const found = registry.lookup(ref);
  if (found.kind === "live") return found.entry;
  if (found.kind === "earlier-page") {
    throw stale(`${ref} is stale: it is from an earlier page of tab ${tabId}, before it navigated`);
  }
  throw invalid(`there is no ref ${ref} in tab ${tabId}: it was never given out on this page`, "Use a ref from the latest read_page or find of this tab.");
}

export function navigatedError(tabId: number, url?: string): MethodError {
  const now = url ? ` (now ${url})` : "";
  return stale(`the refs for tab ${tabId} are stale: the page navigated since the last read_page or find${now}`);
}

/** The read_page result: the rendered tree plus its caps. */
export function readResult(
  tabId: number,
  page: { url: string; title: string },
  snapshot: Snapshot,
  options: ReadOptions,
  registry: RefRegistry,
): ReadPageResult {
  if (options.root) {
    const entry = liveRef(registry, tabId, options.root);
    if (!nodeForRef(snapshot, options.root)) {
      throw stale(`element ${describeRef(options.root, entry)} is not in the page now (removed or hidden)`);
    }
  }
  const rendered = renderSnapshot(snapshot, options);
  let tree = rendered.text;
  if (snapshot.capped) {
    tree +=
      `\n… the page has more than ${MAX_READ_ELEMENTS} elements; the snapshot stops there, so later parts of the ` +
      `page are missing. ${NARROW_HINT}`;
  }
  return {
    tabId,
    url: page.url,
    title: page.title,
    tree,
    refCount: snapshot.refs.size,
    truncated: rendered.truncated || snapshot.capped,
    framesNotExpanded: snapshot.framesNotExpanded,
    chars: rendered.chars,
    maxChars: options.maxChars,
    elements: snapshot.nodeCount,
    maxElements: MAX_READ_ELEMENTS,
    elementsCapped: snapshot.capped,
  };
}

/** The note an action result carries after a re-resolution. */
export function reResolvedNote(ref: string, target: RefTarget): string {
  const where = target.container ? ` in "${target.container}"` : target.landmark ? ` in ${target.landmark}` : "";
  return (
    `${ref} was re-resolved: the page had replaced the element, so ${ref} now points to the new ` +
    `${target.role}${target.name ? ` "${target.name}"` : ""}${where}, which was used.`
  );
}

/** stale_ref for a ref whose element is gone and couldn't be matched again. */
export function goneError(ref: string, entry: RefEntry, reason?: string): MethodError {
  const tail = reason ? `, and it couldn't be re-resolved: ${reason}` : "";
  return stale(`element ${describeRef(ref, entry)} is no longer in the page${tail}`);
}
