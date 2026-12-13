import { describe, expect, it } from "vitest";
import { ErrorCodes, MethodError } from "@hermes-browser-control/shared";
import { buildSnapshot, type AXNode, type FrameInput } from "../src/ax-tree.js";
import { describeTarget, expectOne, matchTarget, parseTarget, textTier, type TargetMatch } from "../src/target.js";

let nextId = 1;

interface Spec {
  role: string;
  name?: string;
  description?: string;
  props?: Record<string, unknown>;
  children?: Spec[];
}

const n = (role: string, name?: string, opts: Partial<Spec> = {}, ...children: Spec[]): Spec => ({ role, name, ...opts, children });
const text = (t: string) => n("StaticText", t);
const focusable = { props: { focusable: true } };

function flatten(spec: Spec): AXNode[] {
  const out: AXNode[] = [];
  const visit = (s: Spec, parentId?: string): string => {
    const id = String(nextId++);
    const node: AXNode = {
      nodeId: id,
      ignored: false,
      role: { type: "role", value: s.role },
      backendDOMNodeId: Number(id) + 1000,
      childIds: [],
      properties: Object.entries(s.props ?? {}).map(([name, value]) => ({ name, value: { type: "x", value } })),
    };
    if (parentId) node.parentId = parentId;
    if (s.name !== undefined) node.name = { type: "computedString", value: s.name };
    if (s.description !== undefined) node.description = { type: "string", value: s.description };
    out.push(node);
    node.childIds = (s.children ?? []).map((c) => visit(c, id));
    return id;
  };
  visit(spec);
  return out;
}

const snap = (spec: Spec) => buildSnapshot({ nodes: flatten(spec), frames: new Map() } as FrameInput);

const card = (title: string, price: string, button = "Add to cart") =>
  n("listitem", "", {}, n("heading", title, { props: { level: 3 } }, text(title)), text(price), n("button", button, focusable, text(button)));

function shop(): Spec {
  return n(
    "RootWebArea",
    "Shop",
    {},
    n(
      "main",
      "",
      {},
      n("heading", "Products", { props: { level: 1 } }, text("Products")),
      n("list", "", {}, card("Red mug", "$9"), card("Blue mug", "$12"), card("Green mug", "$15", "Sold out")),
      n("button", "Save", focusable, text("Save")),
      n("button", "Save draft", focusable, text("Save draft")),
      n("button", "Delete", { props: { focusable: true, disabled: true } }, text("Delete")),
      n(
        "form",
        "Newsletter",
        {},
        n("textbox", "Email", { props: { focusable: true, editable: "plaintext" }, description: "you@example.com" }),
        n("checkbox", "Weekly digest", focusable),
        n("textbox", "Notes", { props: { focusable: true, editable: "richtext" } }),
      ),
    ),
  );
}

const one = (m: TargetMatch) => {
  if (m.kind !== "one") throw new Error(`expected one match, got ${JSON.stringify(m)}`);
  return m.candidate;
};

describe("textTier", () => {
  it("ranks exact, then case-insensitive, then contains", () => {
    expect(textTier("Add to cart", "Add to cart")).toBe(0);
    expect(textTier("Add to  cart ", "add to cart")).toBe(1);
    expect(textTier("Add to cart now", "to cart")).toBe(2);
    expect(textTier("Add to cart now", "to cart", true)).toBeNull();
    expect(textTier("Add to cart", "remove")).toBeNull();
    expect(textTier("Café", "cafe")).toBe(1);
  });
});

describe("parseTarget", () => {
  it("accepts the documented fields and trims text", () => {
    expect(parseTarget({ text: " Save ", role: "button", nth: 0, exact: true })).toEqual({ text: "Save", role: "button", nth: 0, exact: true });
  });

  it("rejects empty, unknown and bad fields with invalid_params", () => {
    for (const bad of [{}, { nth: 1 }, { text: "" }, { text: "a", nth: -1 }, { text: "a", nth: 1.5 }, { text: "a", foo: 1 }, "Save", null, { text: "a", exact: "yes" }]) {
      expect(() => parseTarget(bad)).toThrowError(MethodError);
    }
    try {
      parseTarget({ txt: "Save" }, "fromTarget");
    } catch (err) {
      expect((err as MethodError).code).toBe(ErrorCodes.InvalidParams);
      expect((err as MethodError).message).toContain('fromTarget has an unknown field "txt"');
    }
  });

  it("describes a target for messages", () => {
    expect(describeTarget({ text: "Add to cart", within: "Red mug", nth: 1 })).toBe('{text "Add to cart", within "Red mug", nth 1}');
  });
});

describe("matchTarget", () => {
  it("resolves text inside a button to the button, not the text run", () => {
    const s = snap(shop());
    const c = one(matchTarget(s, { text: "Sold out" }));
    expect(c.role).toBe("button");
    expect(c.ref).toMatch(/^e\d+$/);
    expect(c.name).toBe("Sold out");
  });

  it("prefers an exact match over a substring one (Save vs Save draft)", () => {
    const s = snap(shop());
    expect(one(matchTarget(s, { text: "Save" })).name).toBe("Save");
    expect(one(matchTarget(s, { text: "save" })).name).toBe("Save");
    expect(one(matchTarget(s, { text: "draft" })).name).toBe("Save draft");
  });

  it("does not act on duplicates: ambiguous lists the candidates with their containers", () => {
    const s = snap(shop());
    const m = matchTarget(s, { text: "Add to cart" });
    expect(m.kind).toBe("ambiguous");
    if (m.kind !== "ambiguous") return;
    expect(m.count).toBe(2);
    expect(m.candidates.map((c) => c.container)).toEqual([expect.stringContaining("Red mug"), expect.stringContaining("Blue mug")]);
    try {
      expectOne(m, { text: "Add to cart" });
      expect.fail("should throw");
    } catch (err) {
      const e = err as MethodError;
      expect(e.code).toBe(ErrorCodes.AmbiguousTarget);
      expect(e.message).toMatch(/^2 elements match target \{text "Add to cart"\}: e\d+ button "Add to cart" in "Red mug/);
      expect(e.next).toContain("within");
    }
  });

  it("narrows by within (container text) and nth", () => {
    const s = snap(shop());
    const blue = one(matchTarget(s, { text: "Add to cart", within: "Blue mug" }));
    expect(blue.container).toContain("Blue mug");
    const second = one(matchTarget(s, { text: "Add to cart", nth: 1 }));
    expect(second.ref).toBe(blue.ref);
    const past = matchTarget(s, { text: "Add to cart", nth: 5 });
    expect(past).toEqual({ kind: "none", disabled: [], nthOutOfRange: 2 });
    expect(() => expectOne(past, { text: "Add to cart", nth: 5 })).toThrow(/nth 5 is past the end, only 2/);
  });

  it("narrows by within (a ref)", () => {
    const s = snap(shop());
    const formRef = [...s.refs.entries()].find(([, t]) => t.role === "form")?.[0];
    expect(formRef).toBeDefined();
    const c = one(matchTarget(s, { role: "checkbox", within: formRef! }));
    expect(c.name).toBe("Weekly digest");
    expect(() => matchTarget(s, { text: "Save", within: "e9999" })).toThrow(/within e9999/);
  });

  it("matches role + name, label and placeholder", () => {
    const s = snap(shop());
    expect(one(matchTarget(s, { role: "button", name: "Save draft" })).name).toBe("Save draft");
    expect(one(matchTarget(s, { label: "Email" })).role).toBe("textbox");
    expect(one(matchTarget(s, { placeholder: "you@example" })).name).toBe("Email");
    expect(one(matchTarget(s, { label: "notes" })).name).toBe("Notes");
    // Labels name form fields, not buttons.
    expect(matchTarget(s, { label: "Save" }).kind).toBe("none");
  });

  it("matches headings and plain text that isn't inside a control", () => {
    const s = snap(shop());
    const heading = one(matchTarget(s, { text: "Products" }));
    expect(heading.role).toBe("heading");
    const price = one(matchTarget(s, { text: "$12" }));
    expect(price.role).toBe("text");
    expect(price.ref).toBeUndefined();
    expect(price.container).toContain("Blue mug");
  });

  it("leaves disabled elements out and says so when they were the only match", () => {
    const s = snap(shop());
    const m = matchTarget(s, { text: "Delete" });
    expect(m.kind).toBe("none");
    expect(() => expectOne(m, { text: "Delete" })).toThrowError(expect.objectContaining({ code: ErrorCodes.TargetNotActionable }));
    expect(() => expectOne(matchTarget(s, { text: "Checkout" }), { text: "Checkout" })).toThrowError(
      expect.objectContaining({ code: ErrorCodes.TargetNotFound, message: 'no visible element matches target {text "Checkout"}' }),
    );
  });

  it("exact: whole text only (still ignoring case)", () => {
    const s = snap(shop());
    expect(matchTarget(s, { text: "draft", exact: true }).kind).toBe("none");
    expect(one(matchTarget(s, { text: "save draft", exact: true })).name).toBe("Save draft");
  });

  it("selector: only the selected elements, filtered by the other fields", () => {
    const s = snap(shop());
    const buttons = [...s.refs.values()].filter((t) => t.role === "button");
    const hits = buttons.map((b) => ({ key: b.backendNodeId, tag: "button" }));
    expect(matchTarget(s, { selector: "button" }, hits).kind).toBe("ambiguous");
    expect(one(matchTarget(s, { selector: "button", text: "Sold out" }, hits)).name).toBe("Sold out");
    expect(matchTarget(s, { selector: "button", label: "Email" }, hits).kind).toBe("none");
    // An element the snapshot has no node for still resolves (by its key).
    const bare = one(matchTarget(s, { selector: "#custom" }, [{ key: 424242, tag: "div", text: "Custom widget" }]));
    expect(bare).toMatchObject({ key: 424242, role: "div", name: "Custom widget" });
  });

  it("role alone picks the one element of that role", () => {
    const s = snap(shop());
    expect(one(matchTarget(s, { role: "checkbox" })).name).toBe("Weekly digest");
    expect(matchTarget(s, { role: "textbox" }).kind).toBe("ambiguous");
  });
});
