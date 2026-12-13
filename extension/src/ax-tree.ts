// Accessibility snapshot: turns the AX trees CDP returns
// (Accessibility.getFullAXTree, one per frame) into a compact tree of
// role / name / value / state lines, with short refs (e1, e2, ...) on the
// nodes an agent acts on. Pure: the CDP calls live in page-reader.ts.
import type { LabelCandidate } from "@hermes-browser-control/shared";

export interface AXValue {
  type?: string;
  value?: unknown;
}

export interface AXProperty {
  name: string;
  value: AXValue;
}

/** The subset of CDP's Accessibility.AXNode used here. */
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  /** Secondary text: a placeholder or title not used as the name. */
  description?: AXValue;
  properties?: AXProperty[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** One frame's AX nodes plus the child frames it hosts. */
export interface FrameInput {
  nodes: AXNode[];
  /**
   * Child frames keyed by the backendNodeId of their owner <iframe>. A string
   * is the reason the frame isn't expanded.
   */
  frames?: Map<number, FrameInput | string>;
}

/** CSS-pixel rectangle in viewport coordinates. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BuildOptions {
  /**
   * Boxes of interactive nodes by backendNodeId. null = no layout box (not
   * rendered); a missing entry = not measured (kept). Nodes with a null or
   * zero-size box are left out with their subtree.
   */
  boxes?: Map<number, Box | null>;
  /** Viewport size; nodes entirely outside it are marked offscreen. */
  viewport?: { width: number; height: number };
  /**
   * DOM nodes (backendNodeIds) left out with their subtree: the Hermes
   * overlay, which must never show up or get a ref.
   */
  exclude?: ReadonlySet<number>;
  /**
   * The ref for a node (by backendNodeId). Default: e1, e2... in tree order.
   * Drivers pass a RefRegistry so an element keeps its ref across reads.
   */
  assignRef?: (backendNodeId: number) => string;
  /** Stop after this many nodes (default MAX_SNAPSHOT_NODES); Snapshot.capped says so. */
  maxNodes?: number;
}

export const MAX_SNAPSHOT_NODES = 20_000;

export interface SnapNode {
  role: string;
  name: string;
  value?: string;
  /** Placeholder or title text that isn't the name; searched by find, not rendered. */
  description?: string;
  /** States and attributes, rendered after the name: "focused", "level=2". */
  props: string[];
  ref?: string;
  backendNodeId?: number;
  /**
   * Nodes without a ref: the element behind them (for text, the element
   * holding it), so a target can act on a heading or a run of text.
   */
  domId?: number;
  /** Why an iframe's content is missing. */
  note?: string;
  children: SnapNode[];
}

/**
 * What identifies an element besides its DOM node, so a ref can be matched
 * to the element a re-render put in its place.
 */
export interface RefFingerprint {
  role: string;
  name: string;
  /** Nearest landmark ancestor, e.g. `navigation "Primary"`; "" for none. */
  landmark: string;
  /** Short text of the nearest card/row/list item/dialog/form around it; "" for none. */
  container: string;
  /** Position among the nodes with the same role, name, landmark and container (document order). */
  ordinal: number;
  /** How many nodes share role, name, landmark and container. */
  twins: number;
  /** Position and count among the nodes with the same role, name and landmark (any container). */
  looseOrdinal: number;
  looseTwins: number;
}

export interface RefTarget extends RefFingerprint {
  backendNodeId: number;
  /** Measured and entirely outside the viewport. */
  offscreen?: boolean;
  /** Layout box in viewport CSS px, for measured controls (labeled screenshots draw it). */
  box?: Box;
}

export interface Snapshot {
  /** Top-level nodes (normally one RootWebArea). */
  roots: SnapNode[];
  refs: Map<string, RefTarget>;
  framesNotExpanded: number;
  /** Nodes in the tree. */
  nodeCount: number;
  /** The node cap was hit: the tree is missing the rest of the page. */
  capped: boolean;
  /** Container text (as in RefFingerprint) of a node without a ref; computed on demand. */
  containerOf?: (node: SnapNode) => string;
}

export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
  "ColorWell",
  "Date",
  "DateTime",
  "InputTime",
  "PopUpButton",
  "ToggleButton",
  "DisclosureTriangle",
]);

export const LANDMARK_ROLES = new Set([
  "banner",
  "main",
  "navigation",
  "contentinfo",
  "complementary",
  "search",
  "form",
  "region",
  "dialog",
  "alertdialog",
]);

/** Unnamed wrappers that add nothing; their children take their place. */
const COLLAPSIBLE_ROLES = new Set([
  "generic",
  "none",
  "presentation",
  "LabelText",
  "paragraph",
  "Section",
  "GenericContainer",
  "group",
  "Div",
  "Pre",
  "Abbr",
  "Ruby",
  "time",
  "emphasis",
  "strong",
  "mark",
  "code",
  "subscript",
  "superscript",
  "insertion",
  "deletion",
  "LineBreak",
  "ListMarker",
]);

/** Never shown. */
const DROPPED_ROLES = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);

const MAX_NAME = 120;
const MAX_VALUE = 120;
const MAX_URL = 100;
const MAX_OPTIONS = 25;

const NOT_EXPANDED = "frame not expanded: cross-origin or not loaded";

function str(v: AXValue | undefined): string {
  const raw = v?.value;
  if (raw === undefined || raw === null) return "";
  return String(raw).replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value.value;
}

function roleOf(node: AXNode): string {
  return str(node.role) || "none";
}

/** Nodes worth a ref: controls, landmarks, and anything focusable. */
export function wantsRef(node: AXNode): boolean {
  if (node.ignored || node.backendDOMNodeId === undefined) return false;
  const role = roleOf(node);
  if (INTERACTIVE_ROLES.has(role) || LANDMARK_ROLES.has(role)) return true;
  return prop(node, "focusable") === true && role !== "RootWebArea" && role !== "Iframe" && role !== "MenuListPopup";
}

/** Interactive nodes (not landmarks) whose layout box decides whether they are shown. */
function isInteractive(node: AXNode): boolean {
  return wantsRef(node) && !LANDMARK_ROLES.has(roleOf(node));
}

/** backendNodeIds of every interactive node in a frame and its child frames: the boxes to measure. */
export function boxCandidates(input: FrameInput, exclude?: ReadonlySet<number>): number[] {
  const ids: number[] = [];
  const visit = (frame: FrameInput) => {
    for (const node of frame.nodes) {
      if (isInteractive(node) && !exclude?.has(node.backendDOMNodeId!)) ids.push(node.backendDOMNodeId!);
    }
    for (const child of frame.frames?.values() ?? []) if (typeof child !== "string") visit(child);
  };
  visit(input);
  return ids;
}

function nodeProps(node: AXNode, role: string): string[] {
  const out: string[] = [];
  const flag = (name: string, label = name) => {
    if (prop(node, name) === true) out.push(label);
  };
  if (role !== "RootWebArea") flag("focused");
  flag("disabled");
  const checked = prop(node, "checked");
  if (checked === "true" || checked === true) out.push("checked");
  else if (checked === "mixed") out.push("mixed");
  const pressed = prop(node, "pressed");
  if (pressed === "true" || pressed === true) out.push("pressed");
  else if (pressed === "mixed") out.push("pressed=mixed");
  flag("selected");
  const expanded = prop(node, "expanded");
  if (expanded === true) out.push("expanded");
  else if (expanded === false && role !== "combobox") out.push("collapsed");
  flag("required");
  flag("readonly");
  flag("modal");
  const invalid = prop(node, "invalid");
  if (invalid !== undefined && invalid !== "false" && invalid !== false) out.push("invalid");
  const level = prop(node, "level");
  if (typeof level === "number" && role === "heading") out.push(`level=${level}`);
  const url = prop(node, "url");
  if (role === "link" && typeof url === "string" && url) out.push(`url=${clip(url, MAX_URL)}`);
  return out;
}

function intersects(box: Box, viewport: { width: number; height: number }): boolean {
  return box.x + box.width > 0 && box.y + box.height > 0 && box.x < viewport.width && box.y < viewport.height;
}

export function buildSnapshot(input: FrameInput, options: BuildOptions = {}): Snapshot {
  const refs = new Map<string, RefTarget>();
  let framesNotExpanded = 0;
  let nodeCount = 0;
  let capped = false;
  const maxNodes = options.maxNodes ?? MAX_SNAPSHOT_NODES;
  /** Nodes without a ref, for containerOf on demand. */
  const sources = new WeakMap<SnapNode, { node: AXNode; byId: Map<string, AXNode> }>();

  const buildFrame = (frame: FrameInput): SnapNode[] => {
    const byId = new Map(frame.nodes.map((n) => [n.nodeId, n]));
    const root = frame.nodes.find((n) => n.parentId === undefined || !byId.has(n.parentId)) ?? frame.nodes[0];
    if (!root) return [];

    const buildChildren = (node: AXNode): SnapNode[] =>
      (node.childIds ?? []).flatMap((id) => {
        const child = byId.get(id);
        return child ? build(child) : [];
      });

    const build = (node: AXNode): SnapNode[] => {
      const role = roleOf(node);
      if (DROPPED_ROLES.has(role)) return [];
      const backendId = node.backendDOMNodeId;
      if (backendId !== undefined && options.exclude?.has(backendId)) return [];
      if (node.ignored) return buildChildren(node);

      const props = nodeProps(node, role);
      let offscreen = false;
      let measured: Box | undefined;
      if (backendId !== undefined && isInteractive(node) && options.boxes?.has(backendId)) {
        const box = options.boxes.get(backendId);
        if (!box || box.width <= 0 || box.height <= 0) return []; // hidden or zero-size
        measured = box;
        if (options.viewport && !intersects(box, options.viewport)) {
          props.push("offscreen");
          offscreen = true;
        }
      }
      if (nodeCount >= maxNodes) {
        capped = true;
        return [];
      }
      nodeCount++;

      const out: SnapNode = { role, name: clip(str(node.name), MAX_NAME), props, children: [] };
      const value = str(node.value);
      if (value && role !== "StaticText") out.value = clip(value, MAX_VALUE);
      const description = str(node.description);
      if (description && description !== out.name) out.description = clip(description, MAX_NAME);
      if (wantsRef(node)) {
        out.ref = options.assignRef ? options.assignRef(backendId!) : `e${refs.size + 1}`;
        out.backendNodeId = backendId;
        refs.set(out.ref, {
          backendNodeId: backendId!,
          role,
          name: out.name,
          landmark: landmarkOf(node, byId),
          container: containerText(node, byId),
          ordinal: 0,
          twins: 1,
          looseOrdinal: 0,
          looseTwins: 1,
          ...(offscreen ? { offscreen } : {}),
          ...(measured ? { box: measured } : {}),
        });
      } else {
        const domId = backendId ?? elementAbove(node, byId);
        if (domId !== undefined && !options.exclude?.has(domId)) out.domId = domId;
        sources.set(out, { node, byId });
      }

      if (role === "Iframe") {
        const child = backendId === undefined ? undefined : frame.frames?.get(backendId);
        if (child && typeof child !== "string") {
          out.children = buildFrame(child);
        } else {
          out.note = typeof child === "string" ? child : NOT_EXPANDED;
          framesNotExpanded++;
        }
        return [out];
      }

      // A <select>: list its options inline instead of as child nodes.
      const popup = (node.childIds ?? []).map((id) => byId.get(id)).find((c) => c && roleOf(c) === "MenuListPopup");
      if (popup) {
        const opts = (popup.childIds ?? []).map((id) => byId.get(id)).filter((c): c is AXNode => !!c && !c.ignored);
        const names = opts.slice(0, MAX_OPTIONS).map((o) => JSON.stringify(clip(str(o.name), 60)));
        if (opts.length > MAX_OPTIONS) names.push(`+${opts.length - MAX_OPTIONS} more`);
        out.props.push(`options=[${names.join(", ")}]`);
        return [out];
      }

      let children = buildChildren(node);
      // Text that only repeats this node's name ("button "Go"" > text "Go").
      if (out.name) children = children.filter((c) => !(c.role === "StaticText" && out.name.includes(c.name)));
      out.children = children;

      if (role === "StaticText") return out.name ? [out] : [];
      if (COLLAPSIBLE_ROLES.has(role) && !out.name && !out.ref && !out.value && out.props.length === 0) return children;
      return [out];
    };

    return build(root);
  };

  const roots = buildFrame(input);
  countTwins(refs);
  const containerOf = (node: SnapNode): string => {
    const src = sources.get(node);
    return src ? containerText(src.node, src.byId) : "";
  };
  return { roots, refs, framesNotExpanded, nodeCount, capped, containerOf };
}

/** The nearest element above a text node (its AX parent with a DOM node). */
function elementAbove(node: AXNode, byId: Map<string, AXNode>): number | undefined {
  for (let p = parentOf(node, byId), i = 0; p && i < 10; p = parentOf(p, byId), i++) {
    if (p.backendDOMNodeId !== undefined) return p.backendDOMNodeId;
  }
  return undefined;
}

/** Fill in ordinal/twins: position among refs with the same role, name, landmark (and container). */
function countTwins(refs: Map<string, RefTarget>): void {
  const exact = new Map<string, RefTarget[]>();
  const loose = new Map<string, RefTarget[]>();
  const push = (map: Map<string, RefTarget[]>, key: string, t: RefTarget) => {
    const list = map.get(key);
    if (list) list.push(t);
    else map.set(key, [t]);
  };
  for (const t of refs.values()) {
    const base = `${t.role}\u0000${t.name}\u0000${t.landmark}`;
    push(loose, base, t);
    push(exact, `${base}\u0000${t.container}`, t);
  }
  for (const list of exact.values()) list.forEach((t, i) => ((t.ordinal = i), (t.twins = list.length)));
  for (const list of loose.values()) list.forEach((t, i) => ((t.looseOrdinal = i), (t.looseTwins = list.length)));
}

/** Roles whose text tells duplicate controls apart (a product card, a table row, a dialog). */
const CONTAINER_ROLES = new Set([
  "listitem",
  "row",
  "article",
  "dialog",
  "alertdialog",
  "form",
  "group",
  "region",
  "tabpanel",
]);
const CONTAINER_DEPTH = 6;
const MAX_CONTAINER = 80;
const CONTAINER_VISITS = 400;

function parentOf(node: AXNode, byId: Map<string, AXNode>): AXNode | undefined {
  return node.parentId === undefined ? undefined : byId.get(node.parentId);
}

/** `role "name"` of the nearest landmark around a node, "" if none (within its frame). */
export function landmarkOf(node: AXNode, byId: Map<string, AXNode>): string {
  for (let p = parentOf(node, byId); p; p = parentOf(p, byId)) {
    if (p.ignored) continue;
    const role = roleOf(p);
    if (LANDMARK_ROLES.has(role)) {
      const name = clip(str(p.name), 40);
      return name ? `${role} ${JSON.stringify(name)}` : role;
    }
  }
  return "";
}

/** Text under `node`, leaving out the subtree `skip` and the text of other controls. */
function textUnder(node: AXNode, byId: Map<string, AXNode>, skip: string): string {
  const parts: string[] = [];
  let length = 0;
  let visits = 0;
  const visit = (n: AXNode) => {
    if (n.nodeId === skip || length >= MAX_CONTAINER || visits++ > CONTAINER_VISITS) return;
    if (n !== node && isInteractive(n)) return;
    const role = roleOf(n);
    if (role === "StaticText") {
      const t = str(n.name);
      if (t) {
        parts.push(t);
        length += t.length + 1;
      }
      return;
    }
    for (const id of n.childIds ?? []) {
      const c = byId.get(id);
      if (c) visit(c);
    }
  };
  visit(node);
  return clip(parts.join(" ").replace(/\s+/g, " ").trim(), MAX_CONTAINER);
}

/**
 * Short text of what surrounds a node: the nearest ancestor with text
 * outside other controls, such as a product card (often an unnamed div), a
 * list item, a table row, a dialog or a form. Stops at other landmarks and
 * the document; "" if nothing fits.
 */
export function containerOf(node: AXNode, byId: Map<string, AXNode>): string {
  return containerText(node, byId);
}

function containerText(node: AXNode, byId: Map<string, AXNode>): string {
  let depth = 0;
  for (let p = parentOf(node, byId); p && depth < CONTAINER_DEPTH; p = parentOf(p, byId)) {
    if (p.ignored) continue;
    depth++;
    const role = roleOf(p);
    if (!CONTAINER_ROLES.has(role) && (LANDMARK_ROLES.has(role) || role === "RootWebArea")) break;
    // A named form, dialog or region is known by its name; anything else by its text.
    const name = CONTAINER_ROLES.has(role) ? str(p.name) : "";
    const text = name ? clip(name, MAX_CONTAINER) : textUnder(p, byId, node.nodeId);
    if (text) return text;
  }
  return "";
}

/** One node as a single line (no indentation). */
export function formatNode(node: SnapNode): string {
  const role = node.role === "StaticText" ? "text" : node.role;
  let line = role;
  if (node.name) line += ` ${JSON.stringify(node.name)}`;
  if (node.ref) line += ` [${node.ref}]`;
  if (node.value !== undefined) line += ` value=${JSON.stringify(node.value)}`;
  if (node.props.length) line += ` ${node.props.join(" ")}`;
  if (node.note) line += ` (${node.note})`;
  return line;
}

export type RenderFilter = "interactive" | "all";

export interface RenderOptions {
  filter?: RenderFilter;
  maxChars?: number;
  /** Render only the subtree of this ref (the caller checks it exists). */
  root?: string;
  /** Leave out controls marked offscreen, with their subtrees. */
  viewportOnly?: boolean;
}

/** How to get a shorter tree; part of every truncation note. */
export const NARROW_HINT =
  'Narrow it: filter "interactive" (controls and headings only), ref=<a landmark or container ref> for one ' +
  "subtree, viewport_only=true (skip controls outside the viewport), or find for one element; or raise max_chars.";

export interface Rendered {
  text: string;
  truncated: boolean;
  /** Length the untruncated text would have had. */
  totalChars: number;
  /** Characters in the returned tree (without the truncation note). */
  chars: number;
  lines: number;
  totalLines: number;
}

/** In the interactive view: nodes that keep their own line. */
function keptInteractive(node: SnapNode): boolean {
  return (
    node.ref !== undefined ||
    node.role === "heading" ||
    node.role === "RootWebArea" ||
    node.role === "Iframe" ||
    node.note !== undefined
  );
}

/** The node carrying a ref, searching every frame. */
export function nodeForRef(snapshot: Snapshot, ref: string): SnapNode | undefined {
  const stack = [...snapshot.roots];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.ref === ref) return node;
    stack.push(...node.children);
  }
  return undefined;
}

export function snapshotLines(
  snapshot: Snapshot,
  filter: RenderFilter = "all",
  options: { root?: string; viewportOnly?: boolean } = {},
): string[] {
  const lines: string[] = [];
  const walk = (node: SnapNode, depth: number) => {
    if (options.viewportOnly && node.props.includes("offscreen")) return;
    const keep = filter === "all" || keptInteractive(node);
    if (keep) lines.push(`${"  ".repeat(depth)}- ${formatNode(node)}`);
    for (const child of node.children) walk(child, keep ? depth + 1 : depth);
  };
  const start = options.root ? nodeForRef(snapshot, options.root) : undefined;
  if (start) walk(start, 0);
  else if (!options.root) for (const root of snapshot.roots) walk(root, 0);
  return lines;
}

/** Render to text, cut at maxChars on a line boundary with a note saying so. */
export function renderSnapshot(snapshot: Snapshot, options: RenderOptions = {}): Rendered {
  const lines = snapshotLines(snapshot, options.filter ?? "all", options);
  const totalChars = lines.reduce((n, l) => n + l.length + 1, 0) - (lines.length ? 1 : 0);
  const max = options.maxChars ?? Number.POSITIVE_INFINITY;
  if (totalChars <= max) {
    return {
      text: lines.join("\n"),
      truncated: false,
      totalChars,
      chars: totalChars,
      lines: lines.length,
      totalLines: lines.length,
    };
  }
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost > max) break;
    kept.push(line);
    used += cost;
  }
  const note =
    `… truncated: showing ${kept.length} of ${lines.length} lines (${used} of ${totalChars} chars, ` +
    `max_chars ${max}). ${NARROW_HINT}`;
  return {
    text: kept.length ? `${kept.join("\n")}\n${note}` : note,
    truncated: true,
    totalChars,
    chars: used,
    lines: kept.length,
    totalLines: lines.length,
  };
}

export interface FindQuery {
  query?: string;
  role?: string;
  limit?: number;
}

export interface FoundNode {
  /** The match's ref; absent for text, which reports the enclosing ref as within. */
  ref?: string;
  within?: string;
  role: string;
  name: string;
  /** Controls only: false when outside the viewport (scrolled into view on use). */
  inViewport?: boolean;
  /** Text of the surrounding card/row/list item/dialog/form, to tell duplicates apart. */
  container?: string;
  /** The node as it appears in read_page output. */
  line: string;
}

const STOPWORDS = new Set(["a", "an", "the", "to", "of", "in", "on", "for", "and", "or", "with", "at", "by", "is", "it", "this", "that", "me", "my", "please", "click"]);

/** Query words that name a role; a node with one of these roles counts as matching the word. */
const ROLE_WORDS: Record<string, string[]> = {
  button: ["button", "PopUpButton", "ToggleButton"],
  btn: ["button", "PopUpButton", "ToggleButton"],
  link: ["link"],
  field: ["textbox", "searchbox", "combobox", "spinbutton"],
  input: ["textbox", "searchbox", "combobox", "spinbutton"],
  textbox: ["textbox", "searchbox"],
  box: ["textbox", "searchbox", "combobox", "checkbox"],
  search: ["searchbox"],
  checkbox: ["checkbox"],
  check: ["checkbox"],
  radio: ["radio"],
  dropdown: ["combobox", "listbox", "PopUpButton"],
  select: ["combobox", "listbox"],
  combobox: ["combobox"],
  toggle: ["switch", "checkbox", "ToggleButton"],
  switch: ["switch"],
  tab: ["tab"],
  menu: ["menuitem", "menuitemcheckbox", "menuitemradio", "menu", "menubar"],
  heading: ["heading"],
  title: ["heading"],
  image: ["image", "img"],
  slider: ["slider"],
  option: ["option"],
};

/** Crude English stemming: "subscribing", "subscribed", "subscribes" and "subscribe" all become "subscrib". */
function stem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("es")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** Lower case, no diacritics, camelCase split. */
function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .toLowerCase();
}

function words(text: string): string[] {
  return normalize(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** How well one query word matches a field's words: 1 exact (after stemming), 0.7 prefix, else 0. */
function wordScore(word: string, fieldWords: string[]): number {
  let best = 0;
  for (const w of fieldWords) {
    if (w === word || stem(w) === stem(word)) return 1;
    if (word.length >= 4 && w.length >= 4 && (w.startsWith(word) || word.startsWith(w))) best = 0.7;
  }
  return best;
}

const MIN_FIND_SCORE = 0.4;

/**
 * Ranked text / role search over a snapshot. The query is split into words
 * (stop words dropped, light stemming, prefixes of 4+ letters count 0.7)
 * matched against each node's name, value and description (weight 1), link
 * URL and other states (0.5) and container text (0.3); role words such as
 * "button" or "field" match the node's role. A substring of the whole query
 * in the name always matches. role filters exactly. Nodes without a ref
 * (text) report the nearest ancestor's ref as within.
 */
export function findNodes(snapshot: Snapshot, q: FindQuery): { matches: FoundNode[]; total: number } {
  const query = q.query?.trim() ?? "";
  const role = q.role?.trim().toLowerCase();
  const limit = q.limit ?? 20;
  const all = words(query);
  const qWords = all.filter((w) => !STOPWORDS.has(w)).length ? all.filter((w) => !STOPWORDS.has(w)) : all;
  const phrase = normalize(query).replace(/\s+/g, " ").trim();

  const scored: Array<{ score: number; order: number; match: FoundNode }> = [];
  let order = 0;
  const walk = (node: SnapNode, ancestorRef: string | undefined) => {
    const nodeRole = node.role === "StaticText" ? "text" : node.role;
    const roleOk = !role || nodeRole.toLowerCase() === role;
    const target = node.ref ? snapshot.refs.get(node.ref) : undefined;
    let score = 1;
    if (roleOk && qWords.length) {
      const primaryText = `${node.name} ${node.value ?? ""} ${node.description ?? ""}`;
      const primary = words(primaryText);
      const secondary = words(node.props.join(" "));
      const container = words(target?.container ?? "");
      let sum = 0;
      for (const w of qWords) {
        const roleHit = ROLE_WORDS[w]?.includes(node.role) ? 1 : 0;
        sum += Math.max(roleHit, wordScore(w, primary), 0.5 * wordScore(w, secondary), 0.3 * wordScore(w, container));
      }
      score = sum / qWords.length;
      const primaryNorm = normalize(primaryText).replace(/\s+/g, " ");
      if (phrase && primaryNorm.includes(phrase)) score = Math.max(score, 0.7) + 0.3;
      if (node.ref) score += 0.05;
      if (target?.offscreen) score *= 0.9;
    }
    if (roleOk && score >= MIN_FIND_SCORE) {
      const match: FoundNode = { role: nodeRole, name: node.name, line: formatNode(node) };
      if (node.ref) {
        match.ref = node.ref;
        if (target && isMeasuredControl(node)) match.inViewport = !target.offscreen;
        if (target?.container) match.container = target.container;
      } else if (ancestorRef) match.within = ancestorRef;
      scored.push({ score, order: order++, match });
    }
    for (const child of node.children) walk(child, node.ref ?? ancestorRef);
  };
  for (const root of snapshot.roots) walk(root, undefined);
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return { matches: scored.slice(0, limit).map((s) => s.match), total: scored.length };
}

/** Measured controls at least partly in the viewport: what a labeled screenshot can number. */
export function labelCandidates(snapshot: Snapshot): LabelCandidate[] {
  const out: LabelCandidate[] = [];
  for (const [ref, t] of snapshot.refs) {
    if (!t.box || t.offscreen || LANDMARK_ROLES.has(t.role)) continue;
    out.push({ ref, role: t.role, name: t.name, ...(t.container ? { container: t.container } : {}), box: t.box });
  }
  return out;
}

/** Controls (not landmarks) get an inViewport flag. */
function isMeasuredControl(node: SnapNode): boolean {
  return node.ref !== undefined && !LANDMARK_ROLES.has(node.role);
}
