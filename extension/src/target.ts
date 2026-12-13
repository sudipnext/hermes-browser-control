// Element targets: find the one element a `target` ({ text, role, name,
// label, placeholder, selector, within, nth, exact }) describes, over the same
// snapshot read_page and find use, in Chrome and Firefox alike. Pure: the
// drivers take the snapshot, run the selector, and do the acting.
import { ErrorCodes, MethodError, type TargetSpec } from "@hermes-browser-control/shared";
import { LANDMARK_ROLES, nodeForRef, type Snapshot, type SnapNode } from "./ax-tree.js";
import type { Actionability } from "./actionability.js";
import { REF_PATTERN } from "./ref-tools.js";

/** How many candidates an ambiguous_target error lists. */
export const MAX_CANDIDATES = 8;
const MAX_FIELD = 500;
const MAX_NTH = 1000;

const TEXT_FIELDS = ["text", "name", "label", "placeholder"] as const;
type TextField = (typeof TEXT_FIELDS)[number];

/** Roles that are never a target by text: the page, frames and wrappers. */
const NO_TEXT_ROLES = new Set(["RootWebArea", "Iframe", "LabelText"]);

/** Form fields a label or placeholder can name. */
const LABELLED_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "spinbutton",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "Date",
  "DateTime",
  "InputTime",
  "ColorWell",
]);

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

/** Validate a target param; `what` names it in errors ("target", "fromTarget"). */
export function parseTarget(raw: unknown, what = "target"): TargetSpec {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw invalid(`${what} must be an object`);
  const t = raw as Record<string, unknown>;
  const known = new Set<string>([...TEXT_FIELDS, "role", "selector", "within", "nth", "exact"]);
  for (const key of Object.keys(t)) if (!known.has(key)) throw invalid(`${what} has an unknown field "${key}"`);
  const out: TargetSpec = {};
  for (const key of [...TEXT_FIELDS, "role", "selector", "within"] as const) {
    const v = t[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.trim() === "") throw invalid(`${what}.${key} must be a non-empty string`);
    if (v.length > MAX_FIELD) throw invalid(`${what}.${key} is longer than ${MAX_FIELD} characters`);
    out[key] = v.trim();
  }
  if (t.nth !== undefined) {
    if (typeof t.nth !== "number" || !Number.isInteger(t.nth) || t.nth < 0 || t.nth > MAX_NTH) {
      throw invalid(`${what}.nth must be an integer from 0 (the first match) to ${MAX_NTH}`);
    }
    out.nth = t.nth;
  }
  if (t.exact !== undefined) {
    if (typeof t.exact !== "boolean") throw invalid(`${what}.exact must be true or false`);
    out.exact = t.exact;
  }
  if (!TEXT_FIELDS.some((k) => out[k] !== undefined) && out.role === undefined && out.selector === undefined) {
    throw invalid(`${what} needs at least one of text, role, name, label, placeholder or selector`);
  }
  return out;
}

/** The target in a short form for messages: {text "Add to cart", within "Red mug"}. */
export function describeTarget(t: TargetSpec): string {
  const parts: string[] = [];
  for (const key of [...TEXT_FIELDS, "role", "selector", "within"] as const) {
    if (t[key] !== undefined) parts.push(`${key} ${JSON.stringify(t[key])}`);
  }
  if (t.nth !== undefined) parts.push(`nth ${t.nth}`);
  if (t.exact) parts.push("exact");
  return `{${parts.join(", ")}}`;
}

/** An element the selector matched, in document order (from the driver). */
export interface SelectorHit {
  /** backendNodeId (Chrome) or agent element id (Firefox). */
  key: number;
  /** Tag name, lower case. */
  tag: string;
  /** Short visible text, for elements the snapshot has no node for. */
  text?: string;
}

/** One element a target can resolve to. */
export interface Candidate {
  /** backendNodeId (Chrome) or agent element id (Firefox) of the element to act on. */
  key: number;
  /** Its ref, when it is a control or landmark. */
  ref?: string;
  /** Nearest enclosing ref, for elements without one. */
  within?: string;
  role: string;
  name: string;
  /** Text of the surrounding card/row/list item/dialog/form. */
  container?: string;
  disabled?: boolean;
}

export type TargetMatch =
  | { kind: "one"; candidate: Candidate; /** Matches before nth picked one. */ count: number }
  | { kind: "none"; disabled: Candidate[]; nthOutOfRange?: number }
  | { kind: "ambiguous"; candidates: Candidate[]; count: number };

/** Lower case, single spaces, no diacritics. */
function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 0 exact, 1 ignoring case, 2 contains (unless exact); null no match. */
export function textTier(have: string, want: string, exact = false): 0 | 1 | 2 | null {
  if (!have) return null;
  const h = squash(have);
  const w = squash(want);
  if (h === w) return 0;
  const fh = fold(h);
  const fw = fold(w);
  if (fh === fw) return 1;
  if (!exact && fh.includes(fw)) return 2;
  return null;
}

interface Entry {
  node: SnapNode;
  key: number;
  candidate: Candidate;
  ancestors: SnapNode[];
  /** Is a control (has a ref and isn't a landmark). */
  control: boolean;
  order: number;
}

/** The DOM element a non-ref node stands for (its own, or for text the element holding it). */
function domKey(node: SnapNode): number | undefined {
  return node.backendNodeId ?? node.domId;
}

/** Every node of the snapshot with an element behind it, in document order, with ancestors. */
function collect(snapshot: Snapshot): Entry[] {
  const out: Entry[] = [];
  const walk = (node: SnapNode, ancestors: SnapNode[]) => {
    const key = domKey(node);
    if (key !== undefined && !NO_TEXT_ROLES.has(node.role)) {
      const target = node.ref ? snapshot.refs.get(node.ref) : undefined;
      const owner = node.ref ? undefined : [...ancestors].reverse().find((a) => a.ref);
      const container = target ? target.container : snapshot.containerOf?.(node);
      const candidate: Candidate = {
        key,
        role: node.role === "StaticText" ? "text" : node.role,
        name: node.name,
        ...(node.ref ? { ref: node.ref } : owner?.ref ? { within: owner.ref } : {}),
        ...(container ? { container } : {}),
        ...(node.props.includes("disabled") ? { disabled: true } : {}),
      };
      out.push({ node, key, candidate, ancestors, control: !!node.ref && !LANDMARK_ROLES.has(node.role), order: out.length });
    }
    const next = [...ancestors, node];
    for (const child of node.children) walk(child, next);
  };
  for (const root of snapshot.roots) walk(root, []);
  return out;
}

/** The innermost control around an entry (a button's text acts on the button). */
function enclosingControl(entry: Entry, byNode: Map<SnapNode, Entry>): Entry | undefined {
  for (let i = entry.ancestors.length - 1; i >= 0; i--) {
    const e = byNode.get(entry.ancestors[i]!);
    if (e?.control) return e;
    if (e?.node.ref) return undefined; // A landmark: stop there.
  }
  return undefined;
}

/** How well an entry fits the target's text fields: the worst tier among them, or null. */
function fit(entry: Entry, t: TargetSpec): number | null {
  const node = entry.node;
  let worst = 0;
  const take = (tier: number | null) => {
    if (tier === null) return false;
    worst = Math.max(worst, tier);
    return true;
  };
  for (const field of TEXT_FIELDS) {
    const want = t[field];
    if (want === undefined) continue;
    let tier: number | null;
    switch (field as TextField) {
      case "text":
        // Visible text: a control's or a heading's name, or a run of text. Not landmark labels.
        tier = node.ref && !entry.control ? null : textTier(node.name, want, t.exact);
        break;
      case "name":
        tier = textTier(node.name, want, t.exact);
        break;
      case "label":
        tier = LABELLED_ROLES.has(node.role) ? textTier(node.name, want, t.exact) : null;
        break;
      case "placeholder": {
        if (!LABELLED_ROLES.has(node.role)) {
          tier = null;
          break;
        }
        // Chrome names an unlabelled field after its placeholder.
        const fromDescription = node.description ? textTier(node.description, want, t.exact) : null;
        tier = fromDescription ?? (node.description ? null : textTier(node.name, want, t.exact));
        break;
      }
    }
    if (!take(tier)) return null;
  }
  return worst;
}

function roleOk(entry: Entry, role: string | undefined): boolean {
  if (role === undefined) return true;
  const r = role.toLowerCase();
  const have = entry.candidate.role.toLowerCase();
  return have === r || (r === "statictext" && have === "text");
}

/**
 * Resolve a target over a snapshot. Every given field must match; text
 * fields match exactly, then ignoring case, then as a substring (not with
 * exact), and only the best tier is kept. Text inside a control resolves to
 * the control; at a tie controls beat plain text. Disabled elements are left
 * out (reported in "none" when they were the only matches). With several
 * matches nth picks one (document order), or the result is ambiguous.
 */
export function matchTarget(snapshot: Snapshot, t: TargetSpec, selector?: SelectorHit[]): TargetMatch {
  const entries = collect(snapshot);
  const byNode = new Map(entries.map((e) => [e.node, e]));
  let pool: Entry[] = entries;

  if (selector) {
    // Only the selected elements: the snapshot's node for each, or a bare one.
    const byKey = new Map<number, Entry>();
    for (const e of entries) {
      // A ref'd node wins over the text run of the same element.
      const had = byKey.get(e.key);
      if (!had || (!had.node.ref && e.node.ref)) byKey.set(e.key, e);
    }
    pool = selector.map((hit, i) => {
      const known = byKey.get(hit.key);
      if (known) return known;
      const name = squash(hit.text ?? "");
      const node: SnapNode = { role: hit.tag, name, props: [], children: [], domId: hit.key };
      return { node, key: hit.key, candidate: { key: hit.key, role: hit.tag, name }, ancestors: [], control: false, order: entries.length + i };
    });
  }

  if (t.within !== undefined) {
    if (REF_PATTERN.test(t.within)) {
      const root = nodeForRef(snapshot, t.within);
      if (!root) throw targetError(ErrorCodes.TargetNotFound, `within ${t.within}: no element with that ref is on the page now`, t);
      pool = pool.filter((e) => e.ancestors.includes(root));
    } else {
      const want = t.within;
      pool = pool.filter(
        (e) =>
          (e.candidate.container !== undefined && textTier(e.candidate.container, want) !== null) ||
          e.ancestors.some((a) => a.role !== "RootWebArea" && textTier(a.name, want) !== null),
      );
    }
  }

  // Score, lift text inside controls to the control, keep each element once.
  const scored = new Map<Entry, number>();
  for (const e of pool) {
    const tier = fit(e, t);
    if (tier === null) continue;
    const target = e.control || selector ? e : (enclosingControl(e, byNode) ?? e);
    if (!roleOk(target, t.role)) continue;
    const had = scored.get(target);
    if (had === undefined || tier < had) scored.set(target, tier);
  }
  const found = [...scored.entries()];

  const enabled = found.filter(([e]) => !e.candidate.disabled);
  const disabled = found.filter(([e]) => e.candidate.disabled).map(([e]) => e.candidate);
  if (!enabled.length) return { kind: "none", disabled };

  const best = Math.min(...enabled.map(([, tier]) => tier));
  let top = enabled.filter(([, tier]) => tier === best).map(([e]) => e);
  if (top.some((e) => e.control)) top = top.filter((e) => e.control || !!selector);
  top.sort((a, b) => a.order - b.order);

  if (t.nth !== undefined) {
    const pick = top[t.nth];
    if (!pick) return { kind: "none", disabled: [], nthOutOfRange: top.length };
    return { kind: "one", candidate: pick.candidate, count: top.length };
  }
  if (top.length > 1) {
    return { kind: "ambiguous", candidates: top.slice(0, MAX_CANDIDATES).map((e) => e.candidate), count: top.length };
  }
  return { kind: "one", candidate: top[0]!.candidate, count: 1 };
}

/** `e12 button "Add to cart" in "Red mug $9"`: one candidate on one line. */
export function formatCandidate(c: Candidate): string {
  const id = c.ref ?? (c.within ? `(inside ${c.within})` : "(no ref)");
  let line = `${id} ${c.role}`;
  if (c.name) line += ` ${JSON.stringify(c.name.length > 60 ? `${c.name.slice(0, 59)}…` : c.name)}`;
  if (c.container) line += ` in ${JSON.stringify(c.container)}`;
  if (c.disabled) line += " (disabled)";
  return line;
}

function targetError(code: string, message: string, _t: TargetSpec, next?: string): MethodError {
  return new MethodError(code, message, undefined, next ? { next } : {});
}

/** The one candidate, or the error explaining why there isn't one. */
export function expectOne(match: TargetMatch, t: TargetSpec, what = "target"): Candidate {
  const desc = `${what} ${describeTarget(t)}`;
  if (match.kind === "one") return match.candidate;
  if (match.kind === "ambiguous") {
    const more = match.count > match.candidates.length ? ` (first ${match.candidates.length} shown)` : "";
    throw targetError(
      ErrorCodes.AmbiguousTarget,
      `${match.count} elements match ${desc}${more}: ${match.candidates.map(formatCandidate).join("; ")}`,
      t,
      "Act on one of the listed refs, or narrow the target with within (a container's text or ref) or nth (0 = the first match).",
    );
  }
  if (match.nthOutOfRange !== undefined) {
    throw targetError(
      ErrorCodes.TargetNotFound,
      `${desc}: nth ${t.nth} is past the end, only ${match.nthOutOfRange} element(s) match`,
      t,
      `Use an nth from 0 to ${Math.max(0, match.nthOutOfRange - 1)}, or call find to see the matches.`,
    );
  }
  if (match.disabled.length) {
    throw targetError(
      ErrorCodes.TargetNotActionable,
      `${desc} only matches disabled elements: ${match.disabled.slice(0, MAX_CANDIDATES).map(formatCandidate).join("; ")}`,
      t,
      "Do what enables it first (fill the required fields, pick an option), check with find, then retry.",
    );
  }
  throw targetError(
    ErrorCodes.TargetNotFound,
    `no visible element matches ${desc}`,
    t,
    "Call find with the words you expect, or read_page, and use a ref or loosen the target (drop exact, role or within).",
  );
}

/** What an action resolved a target to, for its result. */
export interface TargetHit {
  x: number;
  y: number;
  ref?: string;
  role: string;
  name: string;
}

/** The result fields naming what was acted on. */
export function actedOn(c: Candidate): { ref?: string; role: string; name: string } {
  return { ...(c.ref ? { ref: c.ref } : {}), role: c.role, name: c.name };
}

/** A failed actionability check as the error for the agent. */
export function actionabilityError(c: Candidate, t: TargetSpec, result: Exclude<Actionability, { ok: true }>, what = "target"): MethodError {
  const subject = `${what} ${describeTarget(t)} resolved to ${formatCandidate(c)}, but`;
  if (result.reason === "covered") {
    return new MethodError(ErrorCodes.TargetCovered, `${subject} ${result.detail}`, undefined, {
      next: "Close or dismiss what covers it (a dialog, cookie banner or menu) or scroll, then retry; take a screenshot if unsure.",
    });
  }
  return new MethodError(ErrorCodes.TargetNotActionable, `${subject} ${result.detail}`);
}
