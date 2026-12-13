import { describe, expect, it } from "vitest";
import { buildSnapshot, findNodes, renderSnapshot, type AXNode, type FrameInput } from "../src/ax-tree.js";
import { readOptions, readResult, liveRef } from "../src/ref-tools.js";
import { RefRegistry, rematch } from "../src/refs.js";

// Each tree() call gives every node new backendDOMNodeIds, the way a
// re-render gives new DOM nodes; reusing one tree keeps them.
let nextId = 1;

interface Spec {
  role: string;
  name?: string;
  description?: string;
  children: Spec[];
  /** Keep this backend id across tree() calls (the same DOM node). */
  backend?: number;
}

const n = (role: string, name?: string, ...children: Spec[]): Spec => ({ role, name, children });
const text = (t: string) => n("StaticText", t);
const same = (backend: number, spec: Spec): Spec => ({ ...spec, backend });

const CONTROLS = new Set(["button", "link", "textbox", "searchbox"]);

function tree(root: Spec): FrameInput {
  const nodes: AXNode[] = [];
  const visit = (s: Spec, parentId?: string): string => {
    const id = String(nextId++);
    const node: AXNode = {
      nodeId: id,
      role: { value: s.role },
      backendDOMNodeId: s.backend ?? 100_000 + Number(id),
      childIds: [],
      properties: CONTROLS.has(s.role) ? [{ name: "focusable", value: { value: true } }] : [],
    };
    if (parentId) node.parentId = parentId;
    if (s.name !== undefined) node.name = { value: s.name };
    if (s.description !== undefined) node.description = { value: s.description };
    nodes.push(node);
    node.childIds = s.children.map((c) => visit(c, id));
    return id;
  };
  visit(root);
  return { nodes };
}

/** A shop: two product cards with the same "Add to cart" button, plus a search field. */
function shop(products = ["Blue mug", "Red mug"]): Spec {
  return n(
    "RootWebArea",
    "Shop",
    n("banner", "", { ...n("searchbox", ""), description: "Search products" }),
    n(
      "main",
      "",
      n(
        "list",
        "",
        ...products.map((p) =>
          n("listitem", "", n("heading", p, text(p)), text("$12"), n("button", "Add to cart", text("Add to cart"))),
        ),
      ),
      n("form", "Newsletter", n("textbox", "Email"), n("button", "Subscribe", text("Subscribe"))),
    ),
  );
}

function build(input: FrameInput, registry: RefRegistry, doc = "doc-1") {
  registry.enterDocument(doc);
  const snapshot = buildSnapshot(input, { assignRef: registry.assign });
  registry.record(snapshot.refs, true);
  return snapshot;
}

const refOf = (snapshot: ReturnType<typeof buildSnapshot>, role: string, name: string, nth = 0) =>
  [...snapshot.refs].filter(([, t]) => t.role === role && t.name === name)[nth]![0];

describe("stable refs", () => {
  it("keeps an element's ref across reads, even when elements appear before it", () => {
    const registry = new RefRegistry();
    const subscribe = same(5001, n("button", "Subscribe", text("Subscribe")));
    const page = (extra: boolean) =>
      n("RootWebArea", "p", ...(extra ? [same(5002, n("button", "New banner button"))] : []), same(5003, n("link", "Home")), subscribe);
    const first = build(tree(page(false)), registry);
    const second = build(tree(page(true)), registry);
    expect(refOf(second, "link", "Home")).toBe(refOf(first, "link", "Home"));
    expect(refOf(second, "button", "Subscribe")).toBe(refOf(first, "button", "Subscribe"));
    // The new element gets a new number, not a reused one.
    expect(refOf(second, "button", "New banner button")).toBe("e3");
  });

  it("starts a new generation on navigation: old refs read as stale, not as missing", () => {
    const registry = new RefRegistry();
    const first = build(tree(shop()), registry, "loader-a");
    const old = refOf(first, "button", "Subscribe");
    const second = build(tree(shop()), registry, "loader-b");
    expect(registry.generation).toBe(2);
    expect(registry.lookup(old)).toEqual({ kind: "earlier-page" });
    // Numbering continues, so a ref of the new page never equals an old one.
    expect(refOf(second, "button", "Subscribe")).not.toBe(old);
    expect(registry.lookup("e999")).toEqual({ kind: "unknown" });
    expect(() => liveRef(registry, 7, old)).toThrow(/from an earlier page of tab 7/);
    expect(() => liveRef(new RefRegistry(), 7, "e1")).toThrow(/no refs yet/);
    expect(() => liveRef(registry, 7, "e999")).toThrow(/never given out/);
  });
});

describe("containers", () => {
  it("tells duplicate buttons apart by their card's text and a form by its name", () => {
    const snapshot = buildSnapshot(tree(shop()));
    const carts = [...snapshot.refs.values()].filter((t) => t.name === "Add to cart");
    expect(carts.map((t) => t.container)).toEqual(["Blue mug $12", "Red mug $12"]);
    expect(carts.map((t) => [t.ordinal, t.twins])).toEqual([
      [0, 1],
      [0, 1],
    ]);
    expect(carts.map((t) => [t.looseOrdinal, t.looseTwins])).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect([...snapshot.refs.values()].find((t) => t.name === "Subscribe")).toMatchObject({
      container: "Newsletter",
      landmark: 'form "Newsletter"',
    });
  });
});

describe("re-resolution", () => {
  it("matches a re-rendered element by role, name, landmark and container", () => {
    const registry = new RefRegistry();
    const before = build(tree(shop()), registry);
    const red = refOf(before, "button", "Add to cart", 1);
    const entry = registry.lookup(red);
    expect(entry.kind).toBe("live");
    if (entry.kind !== "live") return;

    // The SPA re-renders: same page, every node new.
    registry.enterDocument("doc-1");
    const fresh = buildSnapshot(tree(shop()), { assignRef: registry.assign });
    registry.record(fresh.refs, false);
    const match = rematch(entry.entry, fresh.refs);
    expect(match.ok).toBe(true);
    if (!match.ok) return;
    expect(match.target.container).toBe("Red mug $12");
    const rebound = registry.rebind(red, match.target);
    expect(rebound.key).toBe(match.target.backendNodeId);

    // The next read shows the replacement under the old ref.
    const after = buildSnapshot(tree(shop()), { assignRef: registry.assign });
    expect(after.refs.size).toBe(before.refs.size);
    const again = buildSnapshot({ nodes: [] }, { assignRef: registry.assign });
    expect(again.refs.size).toBe(0);
    expect(registry.assign(match.target.backendNodeId)).toBe(red);
  });

  it("uses the position among identical twins when their number is unchanged", () => {
    const rows = (k: number) => n("RootWebArea", "t", n("main", "", ...Array.from({ length: k }, () => n("button", "Delete"))));
    const registry = new RefRegistry();
    const before = build(tree(rows(3)), registry);
    const second = registry.lookup(refOf(before, "button", "Delete", 1));
    if (second.kind !== "live") throw new Error("expected live");
    const fresh = buildSnapshot(tree(rows(3)));
    const match = rematch(second.entry, fresh.refs);
    expect(match.ok && match.target.looseOrdinal).toBe(1);
    // One row fewer: it can't be told which one it was.
    const fewer = rematch(second.entry, buildSnapshot(tree(rows(2))).refs);
    expect(fewer).toEqual({ ok: false, reason: '2 elements now match button "Delete" and it can\'t be told which one it was' });
  });

  it("falls back to role, name and landmark when the container text changed", () => {
    const registry = new RefRegistry();
    const before = build(tree(shop(["Blue mug"])), registry);
    const cart = registry.lookup(refOf(before, "button", "Add to cart"));
    if (cart.kind !== "live") throw new Error("expected live");
    // The price changed in the re-render: still the only Add to cart.
    const fresh = buildSnapshot(tree(shop(["Blue mug, now 10% off"])));
    expect(rematch(cart.entry, fresh.refs)).toMatchObject({ ok: true });
  });

  it("fails when the element is gone", () => {
    const registry = new RefRegistry();
    const before = build(tree(shop()), registry);
    const sub = registry.lookup(refOf(before, "button", "Subscribe"));
    if (sub.kind !== "live") throw new Error("expected live");
    const fresh = buildSnapshot(tree(n("RootWebArea", "Shop", n("main", "", n("button", "Something else")))));
    expect(rematch(sub.entry, fresh.refs)).toEqual({ ok: false, reason: 'no button "Subscribe" is on the page now' });
  });
});

describe("find ranking", () => {
  const snap = () => buildSnapshot(tree(shop()));

  it("ranks by words over name, role and container, and reports container and viewport", () => {
    const found = findNodes(snap(), { query: "add to cart red mug" });
    expect(found.matches[0]).toMatchObject({ role: "button", name: "Add to cart", container: "Red mug $12" });
    expect(found.matches[1]).toMatchObject({ role: "button", name: "Add to cart", container: "Blue mug $12" });
  });

  it("matches role words, placeholders and word stems", () => {
    expect(findNodes(snap(), { query: "email field" }).matches[0]).toMatchObject({ role: "textbox", name: "Email" });
    expect(findNodes(snap(), { query: "search products" }).matches[0]).toMatchObject({ role: "searchbox" });
    expect(findNodes(snap(), { query: "subscribing" }).matches[0]).toMatchObject({ name: "Subscribe" });
    expect(findNodes(snap(), { query: "nothing like this" }).total).toBe(0);
  });

  it("counts every match and caps the list at the limit", () => {
    const found = findNodes(snap(), { role: "button", limit: 2 });
    expect(found.total).toBe(3);
    expect(found.matches).toHaveLength(2);
  });
});

describe("read_page caps and narrowing", () => {
  it("renders one ref's subtree and leaves out offscreen controls on request", () => {
    const input = tree(shop());
    const registry = new RefRegistry();
    const snapshot = build(input, registry);
    const form = refOf(snapshot, "form", "Newsletter");
    const sub = renderSnapshot(snapshot, { root: form }).text;
    expect(sub.split("\n")[0]).toBe(`- form "Newsletter" [${form}]`);
    expect(sub).not.toContain("Add to cart");

    const boxes = new Map(input.nodes.filter((x) => x.role?.value === "button").map((x, i) => [x.backendDOMNodeId!, { x: 0, y: i === 0 ? 0 : 5000, width: 10, height: 10 }]));
    const measured = buildSnapshot(input, { boxes, viewport: { width: 800, height: 600 } });
    const inView = renderSnapshot(measured, { viewportOnly: true }).text;
    expect(inView.match(/Add to cart/g)).toHaveLength(1);
    expect(inView).not.toContain("Subscribe");
    expect(findNodes(measured, { query: "subscribe" }).matches[0]!.inViewport).toBe(false);
  });

  it("reports the caps and says when the element cap cut the page", () => {
    const registry = new RefRegistry();
    registry.enterDocument("d");
    const snapshot = buildSnapshot(tree(shop()), { assignRef: registry.assign, maxNodes: 5 });
    registry.record(snapshot.refs, true);
    expect(snapshot.capped).toBe(true);
    expect(snapshot.nodeCount).toBe(5);
    const result = readResult(1, { url: "u", title: "t" }, snapshot, readOptions({}), registry);
    expect(result).toMatchObject({ truncated: true, elementsCapped: true, elements: 5, maxChars: 20_000 });
    expect(result.tree).toMatch(/more than 20000 elements; .* Narrow it: filter "interactive"/);
  });

  it("rejects a subtree ref that is not on the page", () => {
    const registry = new RefRegistry();
    const snapshot = build(tree(shop()), registry);
    expect(() => readResult(1, { url: "u", title: "t" }, snapshot, readOptions({ ref: "e999" }), registry)).toThrow(
      /there is no ref e999/,
    );
    expect(() => readOptions({ ref: "x" })).toThrow(/ref must look like/);
  });
});
