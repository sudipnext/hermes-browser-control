// Stable element refs. One RefRegistry per tab hands out refs (e1, e2...)
// keyed by the element's DOM identity (Chrome: backendNodeId; Firefox: the
// page agent's element id), so the same element keeps its ref across
// read_page and find calls within a document. Each document is a generation:
// numbering continues across navigations and a ref remembers the generation
// it was issued in, so a ref from an earlier page is told apart from one that
// never existed. Pure: the drivers do the browser calls.
import type { RefFingerprint, RefTarget } from "./ax-tree.js";

export interface RefEntry extends RefFingerprint {
  /** Current DOM identity of the element. */
  key: number;
  /** Shown to the agent (by read_page or find); internal snapshots don't count. */
  issued: boolean;
}

export type RefLookup =
  | { kind: "live"; entry: RefEntry }
  /** Issued for an earlier document of this tab (before a navigation). */
  | { kind: "earlier-page" }
  /** Never issued in this tab. */
  | { kind: "unknown" };

export class RefRegistry {
  private docKey: string | null = null;
  private generationCount = 0;
  private next = 1;
  /** The first ref number of the current document; lower ones are from earlier pages. */
  private firstOfDocument = 1;
  private readonly byKey = new Map<number, string>();
  private readonly entries = new Map<string, RefEntry>();

  /** The document the refs belong to (Chrome: main frame loaderId; Firefox: agent token). */
  get document(): string | null {
    return this.docKey;
  }

  get generation(): number {
    return this.generationCount;
  }

  /** Start a new generation when the document changed. Returns true if it did. */
  enterDocument(docKey: string): boolean {
    if (docKey === this.docKey) return false;
    this.reset();
    this.docKey = docKey;
    this.generationCount++;
    return true;
  }

  /** Drop every ref (Hermes detached). Numbering continues, so old refs read as from an earlier page. */
  reset(): void {
    this.docKey = null;
    this.firstOfDocument = this.next;
    this.byKey.clear();
    this.entries.clear();
  }

  /** The refs the agent saw (find shows only its matches). */
  markIssued(refs: Iterable<string>): void {
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (entry) entry.issued = true;
    }
  }

  /** The element's ref: its existing one, or a new one. For BuildOptions.assignRef. */
  readonly assign = (key: number): string => {
    let ref = this.byKey.get(key);
    if (ref === undefined) {
      ref = `e${this.next++}`;
      this.byKey.set(key, ref);
    }
    return ref;
  };

  /** Store what a snapshot learned about its refs; issued when the agent sees them. */
  record(refs: Map<string, RefTarget>, issued: boolean): void {
    for (const [ref, t] of refs) {
      const prior = this.entries.get(ref);
      const { backendNodeId, offscreen: _offscreen, box: _box, ...fingerprint } = t;
      this.entries.set(ref, { ...fingerprint, key: backendNodeId, issued: issued || (prior?.issued ?? false) });
    }
  }

  lookup(ref: string): RefLookup {
    const entry = this.entries.get(ref);
    if (entry) return { kind: "live", entry };
    const n = Number(ref.slice(1));
    if (Number.isInteger(n) && n >= 1 && n < this.firstOfDocument) return { kind: "earlier-page" };
    return { kind: "unknown" };
  }

  /**
   * Point `ref` at the element a re-render put in its place (`target`, from a
   * fresh snapshot). The ref the fresh snapshot gave that element is dropped
   * if the agent never saw it, so later reads show `ref` again.
   */
  rebind(ref: string, target: RefTarget): RefEntry {
    const entry = this.entries.get(ref);
    if (!entry) throw new Error(`rebind of unknown ref ${ref}`);
    if (this.byKey.get(entry.key) === ref) this.byKey.delete(entry.key);
    const prior = this.byKey.get(target.backendNodeId);
    if (prior !== undefined && prior !== ref && !this.entries.get(prior)?.issued) this.entries.delete(prior);
    if (prior === undefined || !this.entries.has(prior)) this.byKey.set(target.backendNodeId, ref);
    const { backendNodeId, offscreen: _offscreen, box: _box, ...fingerprint } = target;
    const rebound: RefEntry = { ...fingerprint, key: backendNodeId, issued: true };
    this.entries.set(ref, rebound);
    return rebound;
  }
}

export type Rematch = { ok: true; ref: string; target: RefTarget } | { ok: false; reason: string };

/**
 * The element in a fresh snapshot that took the place of a replaced one:
 * same role, name and landmark, and the same container text. When several
 * share all of that, the position among them decides, but only if there are
 * as many as when the ref was read (else it can't be told which one it was).
 * If the container text changed, the same rule runs on role, name and
 * landmark alone. Never guesses: no unique answer means no match.
 */
export function rematch(old: RefFingerprint, fresh: Map<string, RefTarget>): Rematch {
  const loose: Array<[string, RefTarget]> = [];
  for (const entry of fresh) {
    const t = entry[1];
    if (t.role === old.role && t.name === old.name && t.landmark === old.landmark) loose.push(entry);
  }
  const exact = loose.filter(([, t]) => t.container === old.container);
  const pick = (list: Array<[string, RefTarget]>, ordinal: number, twins: number): Rematch | null => {
    if (list.length !== twins || ordinal >= list.length) return null;
    const [ref, target] = list[ordinal]!;
    return { ok: true, ref, target };
  };
  const found = exact.length ? pick(exact, old.ordinal, old.twins) : pick(loose, old.looseOrdinal, old.looseTwins);
  if (found) return found;
  const what = `${old.role}${old.name ? ` "${old.name}"` : ""}`;
  if (loose.length === 0) return { ok: false, reason: `no ${what} is on the page now` };
  const count = exact.length || loose.length;
  return {
    ok: false,
    reason: `${count} elements now match ${what} and it can't be told which one it was`,
  };
}

/** `role "name"` for messages. */
export function describeRef(ref: string, fp: { role: string; name: string }): string {
  return `${ref} (${fp.role}${fp.name ? ` "${fp.name}"` : ""})`;
}
