// Page reading over CDP: read_page (accessibility snapshot with element refs),
// find, get_text and form_input, plus resolving a ref to a point for the
// input tools. Refs live per tab in a RefRegistry keyed by backendNodeId, so
// an element keeps its ref across reads of one document (main frame
// loaderId); after a navigation old refs fail with stale_ref. A ref whose
// element a re-render replaced is matched to the replacement on use.
import {
  ErrorCodes,
  MethodError,
  OVERLAY_HOST_ATTRIBUTE,
  sensitiveFieldReason,
  type FindParams,
  type FindResult,
  type FormInputParams,
  type FormInputResult,
  type GetTextParams,
  type GetTextResult,
  type ReadPageParams,
  type ReadPageResult,
  type ErrorHint,
  type TargetSpec,
} from "@hermes-browser-control/shared";
import {
  boxCandidates,
  buildSnapshot,
  findNodes,
  labelCandidates,
  type AXNode,
  type Box,
  type FrameInput,
  type SnapNode,
  type Snapshot,
} from "./ax-tree.js";
import type { DebuggerSessions } from "./debugger.js";
import { outsideViewport, sensitiveFieldError, type LabelSource, type TabResolver } from "./input.js";
import {
  checkRefFormat,
  findOptions,
  goneError,
  liveRef,
  maxChars,
  navigatedError,
  readOptions,
  readResult,
  reResolvedNote,
  stale,
} from "./ref-tools.js";
import { describeRef, rematch, RefRegistry, type RefEntry } from "./refs.js";
import { effectsProbeExpression, probeElements, probeIdOf, type ProbeOptions, type ProbeResult } from "./effects-probe.js";
import { checkActionable, type Actionability, type ActionabilityOptions } from "./actionability.js";
import {
  actedOn,
  actionabilityError,
  expectOne,
  matchTarget,
  parseTarget,
  type Candidate,
  type SelectorHit,
  type TargetHit,
} from "./target.js";

interface FrameTreeNode {
  frame: { id: string; loaderId: string; url: string; name?: string };
  childFrames?: FrameTreeNode[];
}

interface BoxModel {
  model: { border: number[] };
}

/** The subset of CDP's DOM.Node used here. */
interface DomNode {
  backendNodeId: number;
  nodeName: string;
  /** Flat name/value list. */
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

function hasAttribute(node: DomNode, name: string): boolean {
  const attrs = node.attributes ?? [];
  for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === name) return true;
  return false;
}

/** A ref resolved to a live element, possibly after re-resolution. */
export interface ResolvedRef {
  backendNodeId: number;
  entry: RefEntry;
  /** Set when the element had been replaced and the ref was matched to the replacement. */
  reResolved?: string;
}

/** Frames beyond this many are reported as not expanded. */
const MAX_FRAMES = 30;
/** Interactive nodes measured per read; beyond this they are kept unmeasured. */
const MAX_BOXES = 3000;
const BOX_CONCURRENCY = 25;
/** Text fields whose placeholder find reads from the DOM, at most. */
const MAX_PLACEHOLDERS = 200;
/** Selector matches looked at for a target. */
const MAX_SELECTOR_HITS = 200;
/** Runs in the page with `this` = the target's node (see actionability.ts). */
const ACTIONABLE_FUNCTION = `function (opts) { return (${checkActionable.toString()})(this, opts); }`;
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

function invalid(message: string, hint?: ErrorHint): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message, undefined, hint);
}

function quadBox(quad: number[]): Box {
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Runs in the page with `this` = the element; sets a form control's value. */
const FORM_INPUT_FUNCTION = `function (value) {
  const el = this;
  const describe = () => "<" + el.tagName.toLowerCase() + (el.type ? " type=" + el.type : "") + ">";
  if (!(el instanceof Element)) throw new Error("the ref is not an element");
  if (el.disabled) throw new Error(describe() + " is disabled");
  const fire = () => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  if (el.tagName === "SELECT") {
    const opts = Array.from(el.options);
    const wanted = (Array.isArray(value) ? value : [value]).map(String);
    if (!el.multiple && wanted.length !== 1) throw new Error("this select takes a single value");
    const norm = (s) => s.replace(/\\s+/g, " ").trim().toLowerCase();
    const chosen = wanted.map((w) => {
      const o = opts.find((o) => o.value === w) || opts.find((o) => norm(o.label) === norm(w));
      if (!o) throw new Error('no option "' + w + '"; options: ' + opts.map((o) => JSON.stringify(o.label)).join(", "));
      return o;
    });
    for (const o of opts) o.selected = chosen.includes(o);
    fire();
    return { value: el.multiple ? chosen.map((o) => o.value) : el.value };
  }
  if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
    let on;
    if (typeof value === "boolean") on = value;
    else if (/^(true|on|checked|yes|1)$/i.test(String(value))) on = true;
    else if (/^(false|off|unchecked|no|0)$/i.test(String(value))) on = false;
    else throw new Error("use true or false for a " + el.type);
    if (el.type === "radio" && !on) throw new Error("a radio button can't be unchecked; set another radio in its group");
    // click() toggles and fires click, input and change like a user click.
    if (el.checked !== on) el.click();
    return { checked: el.checked };
  }
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    if (el.readOnly) throw new Error(describe() + " is read-only");
    // The prototype setter, so frameworks that wrap the value property see the change.
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, String(value));
    fire();
    return { value: el.value };
  }
  if (el.isContentEditable) {
    // Select everything and replace it, so the editor sees beforeinput/input like typing.
    const text = String(value);
    el.focus({ preventScroll: true });
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    let done = false;
    try {
      done = text ? el.ownerDocument.execCommand("insertText", false, text) : el.ownerDocument.execCommand("delete", false);
    } catch (e) {
      done = false;
    }
    if (!done) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: text }));
    }
    return { value: el.innerText.replace(/\\n$/, "") };
  }
  throw new Error("form_input works on select, checkbox, radio, input, textarea and contenteditable elements, not " + describe() +
    "; use click or type instead");
}`;

/**
 * Runs in the page (it is serialised, so it must stay self-contained):
 * returns the main readable text. Shared by Chrome (Runtime.evaluate) and
 * Firefox (scripting.executeScript).
 */
export function readPageText(): { title: string; url: string; source: string; text: string } {
  const clean = (t: string) =>
    t
      .split("\n")
      .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const body = document.body ? clean(document.body.innerText) : "";
  const candidates = Array.from(document.querySelectorAll<HTMLElement>("main, [role=main], article"));
  let main = "";
  for (const el of candidates) {
    const t = clean(el.innerText || "");
    if (t.length > main.length) main = t;
  }
  // Prefer the main region unless it holds only a sliver of the page.
  const useMain = main.length > 0 && main.length >= body.length * 0.3;
  return { title: document.title, url: location.href, source: useMain ? "main" : "body", text: useMain ? main : body };
}

const GET_TEXT_EXPRESSION = `(${readPageText.toString()})()`;

/** Validate get_text params: the character limit. */
export function getTextLimit(params: GetTextParams): number {
  return maxChars(params.maxChars);
}

/** The get_text result for what readPageText returned. */
export function getTextResult(
  tabId: number,
  value: { title: string; url: string; source: string; text: string },
  limit: number,
): GetTextResult {
  const { title, url, source, text } = value;
  const truncated = text.length > limit;
  return {
    tabId,
    url,
    title,
    source,
    text: truncated ? `${text.slice(0, limit)}\n… truncated at ${limit} of ${text.length} chars` : text,
    truncated,
  };
}

export class PageReader {
  private readonly registries = new Map<number, RefRegistry>();

  constructor(
    private readonly tabs: TabResolver,
    private readonly sessions: DebuggerSessions,
  ) {}

  /** Hermes detached from the tab: its refs end (numbering continues, so old ones read as stale). */
  forget(tabId: number): void {
    this.registries.get(tabId)?.reset();
  }

  private registry(tabId: number): RefRegistry {
    let registry = this.registries.get(tabId);
    if (!registry) {
      registry = new RefRegistry();
      this.registries.set(tabId, registry);
    }
    return registry;
  }

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  private async frameTree(tabId: number): Promise<FrameTreeNode> {
    const { frameTree } = await this.sessions.send<{ frameTree: FrameTreeNode }>(tabId, "Page.getFrameTree");
    return frameTree;
  }

  private async axNodes(tabId: number, frameId: string): Promise<AXNode[]> {
    const { nodes } = await this.sessions.send<{ nodes: AXNode[] }>(tabId, "Accessibility.getFullAXTree", { frameId });
    return nodes;
  }

  /** The AX trees of a frame and the child frames reachable in this tab's session. */
  private async frameInput(tabId: number, tree: FrameTreeNode, budget: { frames: number }): Promise<FrameInput> {
    const input: FrameInput = { nodes: await this.axNodes(tabId, tree.frame.id), frames: new Map() };
    for (const child of tree.childFrames ?? []) {
      let owner: number;
      try {
        ({ backendNodeId: owner } = await this.sessions.send<{ backendNodeId: number }>(tabId, "DOM.getFrameOwner", {
          frameId: child.frame.id,
        }));
      } catch {
        continue; // No owner element in this frame: nothing to attach it to.
      }
      if (budget.frames <= 0) {
        input.frames!.set(owner, `frame not expanded: more than ${MAX_FRAMES} frames`);
        continue;
      }
      budget.frames--;
      try {
        input.frames!.set(owner, await this.frameInput(tabId, child, budget));
      } catch (err) {
        input.frames!.set(owner, `frame not expanded: ${(err as Error).message}`);
      }
    }
    return input;
  }

  private async box(tabId: number, backendNodeId: number): Promise<Box | null> {
    try {
      const { model } = await this.sessions.send<BoxModel>(tabId, "DOM.getBoxModel", { backendNodeId });
      return quadBox(model.border);
    } catch (err) {
      if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
      return null; // No layout box: not rendered.
    }
  }

  private async boxes(tabId: number, ids: number[]): Promise<Map<number, Box | null>> {
    const out = new Map<number, Box | null>();
    const todo = ids.slice(0, MAX_BOXES);
    for (let i = 0; i < todo.length; i += BOX_CONCURRENCY) {
      const chunk = todo.slice(i, i + BOX_CONCURRENCY);
      const results = await Promise.all(chunk.map((id) => this.box(tabId, id)));
      chunk.forEach((id, j) => out.set(id, results[j]!));
    }
    return out;
  }

  /**
   * backendNodeIds of the Hermes overlay: its host (a child of <html>) and
   * everything under it, closed shadow root included. aria-hidden on the host
   * isn't enough: Chrome can expose the bar's buttons anyway (seen after the
   * user used the bar). Empty when there is no overlay or the DOM can't be read.
   */
  private async overlayNodes(tabId: number): Promise<Set<number>> {
    const ids = new Set<number>();
    try {
      const { root } = await this.sessions.send<{ root: DomNode }>(tabId, "DOM.getDocument", { depth: 2 });
      const html = root.children?.find((c) => c.nodeName === "HTML");
      const hosts = (html?.children ?? []).filter((c) => hasAttribute(c, OVERLAY_HOST_ATTRIBUTE));
      for (const host of hosts) {
        const { node } = await this.sessions.send<{ node: DomNode }>(tabId, "DOM.describeNode", {
          backendNodeId: host.backendNodeId,
          depth: -1,
          pierce: true,
        });
        const visit = (n: DomNode) => {
          ids.add(n.backendNodeId);
          for (const c of n.children ?? []) visit(c);
          for (const r of n.shadowRoots ?? []) visit(r);
        };
        visit(node);
      }
    } catch (err) {
      if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
    }
    return ids;
  }

  private async viewport(tabId: number): Promise<{ width: number; height: number }> {
    const metrics = await this.sessions.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
      tabId,
      "Page.getLayoutMetrics",
    );
    return { width: metrics.cssLayoutViewport.clientWidth, height: metrics.cssLayoutViewport.clientHeight };
  }

  /** A fresh snapshot of the tab, its refs taken from the tab's registry (none marked as seen). */
  private async snapshot(
    tabId: number,
  ): Promise<{ snapshot: Snapshot; url: string; title: string; loaderId: string; registry: RefRegistry }> {
    const tree = await this.frameTree(tabId);
    const input = await this.frameInput(tabId, tree, { frames: MAX_FRAMES });
    const exclude = await this.overlayNodes(tabId);
    const boxes = await this.boxes(tabId, boxCandidates(input, exclude));
    const viewport = await this.viewport(tabId);
    const registry = this.registry(tabId);
    registry.enterDocument(tree.frame.loaderId);
    const snapshot = buildSnapshot(input, { boxes, viewport, exclude, assignRef: registry.assign });
    registry.record(snapshot.refs, false);
    const root = snapshot.roots.find((r) => r.role === "RootWebArea");
    return { snapshot, url: tree.frame.url, title: root?.name ?? "", loaderId: tree.frame.loaderId, registry };
  }

  async read(params: unknown): Promise<ReadPageResult> {
    const p = (params ?? {}) as ReadPageParams;
    const options = readOptions(p);
    const tabId = await this.tabId(p);
    const { snapshot, url, title, registry } = await this.snapshot(tabId);
    registry.markIssued(snapshot.refs.keys());
    return readResult(tabId, { url, title }, snapshot, options, registry);
  }

  // --- Effects reports (effects.ts) ------------------------------------------------

  /** Run the effects probe in the tab's top document (page main world). */
  async effectsProbe(tabId: number, options: ProbeOptions): Promise<ProbeResult> {
    const { result, exceptionDetails } = await this.sessions.send<{
      result: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tabId, "Runtime.evaluate", { expression: effectsProbeExpression(options), returnByValue: true });
    if (exceptionDetails) {
      throw new MethodError(ErrorCodes.Internal, `effects probe failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    }
    return result.value as ProbeResult;
  }

  /** The probe id of a live ref's element (no re-resolution: a replaced element has none). */
  async probeIdOfRef(tabId: number, ref: string): Promise<number | undefined> {
    const found = this.registries.get(tabId)?.lookup(ref);
    if (found?.kind !== "live") return undefined;
    const {
      object: { objectId },
    } = await this.sessions.send<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId: found.entry.key });
    if (!objectId) return undefined;
    try {
      const { result } = await this.sessions.send<{ result: { value?: unknown } }>(tabId, "Runtime.callFunctionOn", {
        functionDeclaration: probeIdOf.toString(),
        objectId,
        returnByValue: true,
      });
      return typeof result.value === "number" ? result.value : undefined;
    } finally {
      this.sessions.send(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }

  /**
   * Refs for elements the probe saw, from a fresh snapshot (elements read_page
   * wouldn't give a ref get none). They are shown to the agent, so issued.
   */
  async refsForProbe(tabId: number, ids: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (!ids.length) return out;
    const { result } = await this.sessions.send<{ result: { objectId?: string } }>(tabId, "Runtime.evaluate", {
      expression: `(${probeElements.toString()})(${JSON.stringify(ids)})`,
    });
    if (!result.objectId) return out;
    const backendByProbe = new Map<number, number>();
    try {
      const { result: props } = await this.sessions.send<{ result: Array<{ name: string; value?: { objectId?: string } }> }>(
        tabId,
        "Runtime.getProperties",
        { objectId: result.objectId, ownProperties: true },
      );
      await Promise.all(
        props.map(async (prop) => {
          const index = Number(prop.name);
          const objectId = prop.value?.objectId;
          if (!Number.isInteger(index) || !objectId || ids[index] === undefined) return;
          try {
            const { node } = await this.sessions.send<{ node: { backendNodeId: number } }>(tabId, "DOM.describeNode", { objectId });
            backendByProbe.set(ids[index]!, node.backendNodeId);
          } catch {
            // Gone meanwhile.
          }
        }),
      );
    } finally {
      this.sessions.send(tabId, "Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
    }
    if (!backendByProbe.size) return out;
    const { snapshot, registry } = await this.snapshot(tabId);
    const refByBackend = new Map<number, string>();
    for (const [ref, target] of snapshot.refs) refByBackend.set(target.backendNodeId, ref);
    for (const [probeId, backendNodeId] of backendByProbe) {
      const ref = refByBackend.get(backendNodeId);
      if (ref) out.set(probeId, ref);
    }
    registry.markIssued(out.values());
    return out;
  }

  /** Whether a node still exists and is attached to its document. */
  private async connected(tabId: number, backendNodeId: number): Promise<boolean> {
    let objectId: string | undefined;
    try {
      ({
        object: { objectId },
      } = await this.sessions.send<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId }));
    } catch (err) {
      if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
      return false; // No node with that id any more.
    }
    if (!objectId) return false;
    try {
      const { result } = await this.sessions.send<{ result: { value?: unknown } }>(tabId, "Runtime.callFunctionOn", {
        functionDeclaration: "function () { return this.isConnected; }",
        objectId,
        returnByValue: true,
      });
      return result.value === true;
    } finally {
      this.sessions.send(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }

  /**
   * The live element behind a ref. If a re-render replaced it, a fresh
   * snapshot is matched against what the ref was (see rematch) and the ref
   * moves to the replacement; no unique match is stale_ref.
   */
  async resolve(tabId: number, ref: unknown): Promise<ResolvedRef> {
    checkRefFormat(ref);
    const registry = this.registries.get(tabId);
    const entry = liveRef(registry, tabId, ref);
    const tree = await this.frameTree(tabId);
    if (tree.frame.loaderId !== registry!.document) throw navigatedError(tabId, tree.frame.url);
    if (await this.connected(tabId, entry.key)) return { backendNodeId: entry.key, entry };

    const fresh = await this.snapshot(tabId);
    if (fresh.loaderId !== tree.frame.loaderId) throw navigatedError(tabId, fresh.url);
    const match = rematch(entry, fresh.snapshot.refs);
    if (!match.ok) throw goneError(ref, entry, match.reason);
    const rebound = registry!.rebind(ref, match.target);
    return { backendNodeId: rebound.key, entry: rebound, reResolved: reResolvedNote(ref, match.target) };
  }

  /** CDP errors about a node that is gone or no longer rendered become stale_ref. */
  private staleNode(err: unknown, ref: string, target: { role: string; name: string }): never {
    if (err instanceof MethodError && err.code === ErrorCodes.Internal) {
      const what = describeRef(ref, target);
      if (/no node|detached|not found/i.test(err.message)) {
        throw stale(`element ${what} is no longer in the page`);
      }
      if (/box model|layout/i.test(err.message)) {
        throw stale(`element ${what} is not rendered any more (hidden or removed)`);
      }
    }
    throw err;
  }

  /** A remote object id for a ref's element (wait_for runs its page check on it). */
  async refObject(tabId: number, ref: unknown): Promise<string> {
    const resolved = await this.resolve(tabId, ref);
    const target = { backendNodeId: resolved.backendNodeId, role: resolved.entry.role, name: resolved.entry.name };
    let objectId: string | undefined;
    try {
      const reply = await this.sessions.send<{ object?: { objectId?: string } }>(tabId, "DOM.resolveNode", {
        backendNodeId: target.backendNodeId,
      });
      objectId = reply?.object?.objectId;
    } catch (err) {
      this.staleNode(err, ref as string, target);
    }
    if (!objectId) throw stale(`element ${ref as string} is no longer in the page`);
    return objectId;
  }

  /**
   * Viewport point (CSS px) at the centre of a ref's element, scrolled into
   * view first unless scroll is false. The part outside the viewport is ignored.
   */
  async refPoint(
    tabId: number,
    ref: unknown,
    options: { scroll?: boolean } = {},
  ): Promise<{ x: number; y: number; reResolved?: string }> {
    const resolved = await this.resolve(tabId, ref);
    const backendNodeId = resolved.backendNodeId;
    let box: Box;
    try {
      if (options.scroll !== false) await this.sessions.send(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId });
      const { model } = await this.sessions.send<BoxModel>(tabId, "DOM.getBoxModel", { backendNodeId });
      box = quadBox(model.border);
    } catch (err) {
      this.staleNode(err, ref as string, resolved.entry);
    }
    const viewport = await this.viewport(tabId);
    const left = Math.max(box.x, 0);
    const top = Math.max(box.y, 0);
    const right = Math.min(box.x + box.width, viewport.width);
    const bottom = Math.min(box.y + box.height, viewport.height);
    if (right <= left || bottom <= top) {
      throw outsideViewport(ref as string, box);
    }
    const at = { x: round2((left + right) / 2), y: round2((top + bottom) / 2) };
    return resolved.reResolved ? { ...at, reResolved: resolved.reResolved } : at;
  }

  /** Elements matching a CSS selector in the top document, in document order. */
  private async selectorHits(tabId: number, selector: string, what: string): Promise<SelectorHit[]> {
    let nodeIds: number[];
    try {
      const { root } = await this.sessions.send<{ root: { nodeId: number } }>(tabId, "DOM.getDocument", { depth: 0 });
      ({ nodeIds } = await this.sessions.send<{ nodeIds: number[] }>(tabId, "DOM.querySelectorAll", {
        nodeId: root.nodeId,
        selector,
      }));
    } catch (err) {
      if (err instanceof MethodError && err.code === ErrorCodes.Internal) {
        throw invalid(`${what}.selector ${JSON.stringify(selector)} is not a valid CSS selector`);
      }
      throw err;
    }
    const hits: SelectorHit[] = [];
    for (const nodeId of nodeIds.slice(0, MAX_SELECTOR_HITS)) {
      try {
        const { node } = await this.sessions.send<{ node: { backendNodeId: number; localName?: string; nodeName: string } }>(
          tabId,
          "DOM.describeNode",
          { nodeId },
        );
        hits.push({ key: node.backendNodeId, tag: node.localName || node.nodeName.toLowerCase() });
      } catch (err) {
        if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
      }
    }
    return hits;
  }

  /** The one element a target describes, over a fresh snapshot (errors: target_not_found, ambiguous_target...). */
  async resolveTarget(tabId: number, raw: unknown, what = "target"): Promise<{ candidate: Candidate; spec: TargetSpec }> {
    const spec = parseTarget(raw, what);
    const { snapshot, registry } = await this.snapshot(tabId);
    if (spec.placeholder !== undefined || spec.text !== undefined) await this.addPlaceholders(tabId, snapshot);
    const selector = spec.selector !== undefined ? await this.selectorHits(tabId, spec.selector, what) : undefined;
    const match = matchTarget(snapshot, spec, selector);
    const shown = match.kind === "one" ? [match.candidate] : match.kind === "ambiguous" ? match.candidates : match.disabled;
    registry.markIssued(shown.flatMap((c) => [c.ref, c.within].filter((r): r is string => !!r)));
    return { candidate: expectOne(match, spec, what), spec };
  }

  /** Run the actionability checks (actionability.ts) on a node. */
  private async actionable(tabId: number, backendNodeId: number, opts: ActionabilityOptions): Promise<Actionability> {
    const gone: Actionability = { ok: false, reason: "gone", detail: "it is no longer in the page" };
    let objectId: string | undefined;
    try {
      ({
        object: { objectId },
      } = await this.sessions.send<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId }));
    } catch (err) {
      if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
      return gone;
    }
    if (!objectId) return gone;
    try {
      const { result, exceptionDetails } = await this.sessions.send<{
        result: { value?: Actionability };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tabId, "Runtime.callFunctionOn", {
        functionDeclaration: ACTIONABLE_FUNCTION,
        objectId,
        arguments: [{ value: opts }],
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails || !result.value) {
        const why = exceptionDetails?.exception?.description ?? exceptionDetails?.text ?? "no result";
        throw new MethodError(ErrorCodes.Internal, `the actionability check failed in the page: ${why.split("\n")[0]}`);
      }
      return result.value;
    } finally {
      this.sessions.send(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }

  /**
   * Resolve a target and check it can be acted on: scrolled into view,
   * visible, still, and for pointer actions enabled and not covered. The
   * point is measured after scrolling, at the visible part's centre.
   */
  async targetPoint(
    tabId: number,
    raw: unknown,
    options: { scroll?: boolean; pointer?: boolean; what?: string } = {},
  ): Promise<TargetHit> {
    const what = options.what ?? "target";
    const { candidate, spec } = await this.resolveTarget(tabId, raw, what);
    const result = await this.actionable(tabId, candidate.key, {
      scroll: options.scroll !== false,
      pointer: options.pointer !== false,
      overlayAttribute: OVERLAY_HOST_ATTRIBUTE,
    });
    if (!result.ok) throw actionabilityError(candidate, spec, result, what);
    return { x: result.x, y: result.y, ...actedOn(candidate) };
  }

  /**
   * Chrome leaves a text field's placeholder out of the AX tree when a label
   * names the field; find matches on it, so read it from the DOM.
   */
  private async addPlaceholders(tabId: number, snapshot: Snapshot): Promise<void> {
    const fields: SnapNode[] = [];
    const walk = (node: SnapNode) => {
      if (node.backendNodeId !== undefined && node.description === undefined && FIELD_ROLES.has(node.role)) fields.push(node);
      for (const child of node.children) walk(child);
    };
    for (const root of snapshot.roots) walk(root);
    const todo = fields.slice(0, MAX_PLACEHOLDERS);
    for (let i = 0; i < todo.length; i += BOX_CONCURRENCY) {
      await Promise.all(
        todo.slice(i, i + BOX_CONCURRENCY).map(async (field) => {
          try {
            const { node } = await this.sessions.send<{ node: { attributes?: string[] } }>(tabId, "DOM.describeNode", {
              backendNodeId: field.backendNodeId,
            });
            const attrs = node.attributes ?? [];
            const at = attrs.findIndex((a, k) => k % 2 === 0 && a === "placeholder");
            const placeholder = at >= 0 ? attrs[at + 1]!.trim() : "";
            if (placeholder && placeholder !== field.name) field.description = placeholder.slice(0, 200);
          } catch (err) {
            if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
          }
        }),
      );
    }
  }

  /** Interactive elements in view with their refs, for a labeled screenshot. */
  async labelSource(tabId: number): Promise<LabelSource> {
    const { snapshot, registry } = await this.snapshot(tabId);
    return { candidates: labelCandidates(snapshot), issue: (refs) => registry.markIssued(refs) };
  }

  /** Ranked search over a fresh snapshot: no read_page needed first, and refs match read_page's. */
  async find(params: unknown): Promise<FindResult> {
    const p = (params ?? {}) as FindParams;
    const query = findOptions(p);
    const tabId = await this.tabId(p);
    const { snapshot, registry } = await this.snapshot(tabId);
    if (query.query?.trim()) await this.addPlaceholders(tabId, snapshot);
    const found = findNodes(snapshot, query);
    registry.markIssued(found.matches.flatMap((m) => [m.ref, m.within].filter((r): r is string => !!r)));
    return { tabId, ...found };
  }

  async getText(params: unknown): Promise<GetTextResult> {
    const p = (params ?? {}) as GetTextParams;
    const limit = getTextLimit(p);
    const tabId = await this.tabId(p);
    const { result, exceptionDetails } = await this.sessions.send<{
      result: { value?: { title: string; url: string; source: string; text: string } };
      exceptionDetails?: { text?: string };
    }>(tabId, "Runtime.evaluate", { expression: GET_TEXT_EXPRESSION, returnByValue: true });
    if (exceptionDetails || !result.value) {
      throw new MethodError(ErrorCodes.Internal, `could not read the page text: ${exceptionDetails?.text ?? "no result"}`);
    }
    return getTextResult(tabId, result.value, limit);
  }

  private async assertNotSensitive(tabId: number, ref: string, target: ResolvedRef): Promise<void> {
    let node: { nodeName: string; attributes?: string[] };
    try {
      ({ node } = await this.sessions.send<{ node: { nodeName: string; attributes?: string[] } }>(
        tabId,
        "DOM.describeNode",
        { backendNodeId: target.backendNodeId },
      ));
    } catch (err) {
      this.staleNode(err, ref, target.entry);
    }
    const attrs = node.attributes ?? [];
    const attr = (name: string) => {
      for (let i = 0; i + 1 < attrs.length; i += 2) if (attrs[i]!.toLowerCase() === name) return attrs[i + 1]!;
      return null;
    };
    const reason = sensitiveFieldReason({ tag: node.nodeName, type: attr("type"), autocomplete: attr("autocomplete") });
    if (reason) throw sensitiveFieldError(reason);
  }

  async formInput(params: unknown): Promise<FormInputResult> {
    const p = (params ?? {}) as FormInputParams;
    const value = p.value as unknown;
    const okValue =
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (Array.isArray(value) && value.every((v) => typeof v === "string"));
    if (!okValue) throw invalid("value must be a string, number, boolean or array of strings");
    const tabId = await this.tabId(p);
    if ((p.ref === undefined) === (p.target === undefined)) throw invalid("pass either ref or target (one of the two)");
    let target: ResolvedRef;
    let label: string;
    let named: { role?: string; name?: string } = {};
    if (p.target !== undefined) {
      const { candidate } = await this.resolveTarget(tabId, p.target);
      if (!candidate.ref) {
        throw invalid(`target resolved to text (${candidate.role} ${JSON.stringify(candidate.name)}), not a form control`, {
          next: "Describe the field itself: its label, placeholder or role (textbox, combobox, checkbox...).",
        });
      }
      p.ref = candidate.ref;
      target = { backendNodeId: candidate.key, entry: { role: candidate.role, name: candidate.name } as RefEntry };
      named = { role: candidate.role, name: candidate.name };
    } else {
      target = await this.resolve(tabId, p.ref);
      named = { role: target.entry.role, name: target.entry.name };
    }
    label = p.ref!;
    await this.assertNotSensitive(tabId, label, target);
    let objectId: string | undefined;
    try {
      ({
        object: { objectId },
      } = await this.sessions.send<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", {
        backendNodeId: target.backendNodeId,
      }));
    } catch (err) {
      this.staleNode(err, label, target.entry);
    }
    if (!objectId) throw stale(`element ${describeRef(label, target.entry)} is no longer in the page`);
    try {
      const { result, exceptionDetails } = await this.sessions.send<{
        result: { value?: { value?: string | string[]; checked?: boolean } };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tabId, "Runtime.callFunctionOn", {
        functionDeclaration: FORM_INPUT_FUNCTION,
        objectId,
        arguments: [{ value }],
        returnByValue: true,
      });
      if (exceptionDetails) {
        const description = exceptionDetails.exception?.description ?? exceptionDetails.text ?? "failed";
        throw invalid(`form_input on ${label}: ${description.split("\n")[0]!.replace(/^Error: /, "")}`);
      }
      return {
        tabId,
        ref: label,
        ...named,
        ...(result.value ?? {}),
        ...(target.reResolved ? { reResolved: target.reResolved } : {}),
      };
    } finally {
      this.sessions.send(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
}
