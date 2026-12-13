// The page half of effects reports: a cheap look at the top document taken
// just before an action and again after it settled. It lists the
// interactive elements, landmarks, headings and live regions (alerts, status
// messages) that are visible and intersect the viewport, with role, an
// approximate name, value and states, plus the ids of every visible
// candidate (in view or not, so an element that only scrolled into view
// isn't reported as new). effects.ts diffs two of these.
//
// The functions here run in the page: they are serialised for Chrome's
// Runtime.evaluate / scripting.executeScript, so each must stay
// self-contained (no imports, no helpers outside the function). Firefox's
// page agent imports effectsProbe and passes its own idOf, so probe ids are
// the agent's element ids (the keys its refs use).

/** One element the probe saw. */
export interface ProbeElement {
  /** Stable per element within a document. */
  id: number;
  role: string;
  name: string;
  value?: string;
  /** States present on the element: checked, selected, expanded, pressed ("true"/"false"/"mixed"), disabled, invalid ("true"). */
  s?: Record<string, string>;
  /** Viewport box in CSS px: x, y, width, height (rounded). */
  box: [number, number, number, number];
  /** Not in the viewport (reported because it was asked for in include). */
  out?: true;
}

export interface ProbeOptions {
  /** Report these element ids even when outside the viewport (the action's target). */
  include?: number[];
  /** Candidates looked at, at most (document order). */
  maxCandidates?: number;
  /** Elements in view described, at most. */
  maxDetails?: number;
}

export interface ProbeResult {
  /** Per document: a different token means a new page. */
  token: string;
  url: string;
  title: string;
  scroll: [number, number];
  viewport: [number, number];
  /** Elements in the viewport (and included ones), document order. */
  els: ProbeElement[];
  /** Ids of every visible candidate, in view or not. */
  visible: number[];
  /** The focused element (none when the body has focus). */
  focus?: ProbeElement;
  /** Too many candidates: the lists stop at the caps. */
  capped?: true;
}

/** Runs in the page. `idOf` (Firefox agent) supplies element ids; else the probe keeps its own. */
export function effectsProbe(opts: ProbeOptions, idOf?: (el: Element) => number): ProbeResult {
  const KEY = Symbol.for("hermes.effects");
  const g = globalThis as unknown as Record<symbol, unknown>;
  type Store = { token: string; next: number; ids: WeakMap<Element, number>; els: Map<number, WeakRef<Element>> };
  let store = g[KEY] as Store | undefined;
  if (!store) {
    store = {
      token: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      next: 1,
      ids: new WeakMap(),
      els: new Map(),
    };
    Object.defineProperty(g, KEY, { value: store, configurable: true });
  }
  const st = store;
  const idFor = (el: Element): number => {
    let id = idOf ? idOf(el) : st.ids.get(el);
    if (id === undefined) {
      id = st.next++;
      st.ids.set(el, id);
    }
    st.els.set(id, new WeakRef(el));
    return id;
  };
  if (st.els.size > 20_000) {
    for (const [id, ref] of st.els) if (!ref.deref()) st.els.delete(id);
  }

  const maxCandidates = opts.maxCandidates ?? 3000;
  const maxDetails = opts.maxDetails ?? 400;
  const KEEP = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch",
    "slider", "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem",
    "banner", "main", "navigation", "contentinfo", "complementary", "search", "form", "region", "dialog",
    "alertdialog", "heading", "alert", "status", "log", "menu", "tooltip", "tabpanel", "progressbar",
  ]);
  const LIVE = new Set(["alert", "status", "log"]);
  const FROM_CONTENT = new Set([
    "button", "link", "heading", "tab", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem",
    "checkbox", "radio", "switch", "tooltip", "alert", "status", "log",
  ]);
  const SELECTOR =
    'a[href],area[href],button,input:not([type="hidden"]),select,textarea,summary,' +
    '[contenteditable]:not([contenteditable="false"]),[role],h1,h2,h3,h4,h5,h6,nav,main,form,dialog,aside,header,' +
    'footer,section[aria-label],section[aria-labelledby],output,[aria-live]:not([aria-live="off"])';
  const squash = (t: string | null | undefined) => (t ?? "").replace(/\s+/g, " ").trim();
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

  const inputRole = (el: HTMLInputElement): string | null => {
    switch ((el.type || "text").toLowerCase()) {
      case "button":
      case "submit":
      case "reset":
      case "image":
      case "file":
        return "button";
      case "checkbox":
        return el.getAttribute("role") === "switch" ? "switch" : "checkbox";
      case "radio":
        return "radio";
      case "range":
        return "slider";
      case "number":
        return "spinbutton";
      case "search":
        return "searchbox";
      case "color":
      case "date":
      case "datetime-local":
      case "month":
      case "time":
      case "week":
        return "textbox";
      default:
        return el.hasAttribute("list") ? "combobox" : "textbox";
    }
  };
  const roleOf = (el: Element): string | null => {
    const explicit = squash(el.getAttribute("role")).split(" ")[0];
    if (explicit) return KEEP.has(explicit) ? explicit : null;
    const live = el.getAttribute("aria-live");
    switch (el.localName) {
      case "a":
      case "area":
        return el.hasAttribute("href") ? "link" : null;
      case "button":
        return "button";
      case "summary":
        return "button";
      case "input":
        return inputRole(el as HTMLInputElement);
      case "select":
        return (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1 ? "listbox" : "combobox";
      case "textarea":
        return "textbox";
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return "heading";
      case "nav":
        return "navigation";
      case "main":
        return "main";
      case "form":
        return "form";
      case "dialog":
        return "dialog";
      case "aside":
        return "complementary";
      case "header":
      case "footer":
        if (el.parentElement?.closest("article,aside,main,nav,section")) return null;
        return el.localName === "header" ? "banner" : "contentinfo";
      case "section":
        return "region";
      case "output":
        return "status";
    }
    if (live === "assertive") return "alert";
    if (live === "polite") return "status";
    const ce = el as HTMLElement;
    if (ce.isContentEditable && !(ce.parentElement && ce.parentElement.isContentEditable)) return "textbox";
    return null;
  };
  const textOf = (el: Element) => squash(el.textContent);
  const nameOf = (el: Element, role: string): string => {
    const doc = el.ownerDocument;
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = squash(by.split(/\s+/).map((id) => doc.getElementById(id)?.textContent ?? "").join(" "));
      if (t) return t;
    }
    const aria = squash(el.getAttribute("aria-label"));
    if (aria) return aria;
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length) {
      const t = squash(Array.from(labels).map((l) => l.textContent ?? "").join(" "));
      if (t) return t;
    }
    if (el.localName === "input") {
      const input = el as HTMLInputElement;
      if (["button", "submit", "reset"].includes(input.type)) return squash(input.value) || (input.type === "submit" ? "Submit" : "");
      if (input.type === "image") return squash(input.alt);
    }
    if (el.localName === "area") return squash((el as HTMLAreaElement).alt);
    if (FROM_CONTENT.has(role)) {
      let t = textOf(el);
      if (!t && role !== "alert" && role !== "status" && role !== "log") {
        const img = el.querySelector("img[alt],svg[aria-label]");
        t = squash(img?.getAttribute("alt") ?? img?.getAttribute("aria-label"));
      }
      if (t) return t;
    }
    if (role === "dialog" || role === "alertdialog") {
      const h = el.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]");
      if (h) return textOf(h);
    }
    return squash(el.getAttribute("placeholder")) || squash(el.getAttribute("title"));
  };
  const sensitive = (el: HTMLInputElement) =>
    el.type === "password" || /\b(cc-|one-time-code|current-password|new-password)/.test(el.getAttribute("autocomplete") ?? "");
  const valueOf = (el: Element, role: string): string | undefined => {
    if (el.localName === "input") {
      const input = el as HTMLInputElement;
      if (["checkbox", "radio", "button", "submit", "reset", "image", "file"].includes(input.type)) return undefined;
      if (sensitive(input)) return input.value ? "(hidden)" : "";
      return input.value;
    }
    if (el.localName === "textarea") return (el as HTMLTextAreaElement).value;
    if (el.localName === "select") {
      return Array.from((el as HTMLSelectElement).selectedOptions)
        .map((o) => squash(o.label || o.text))
        .join(", ");
    }
    if (role === "textbox" && (el as HTMLElement).isContentEditable) return textOf(el);
    const now = el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow");
    if (now !== null && (role === "slider" || role === "spinbutton" || role === "progressbar")) return now;
    return undefined;
  };
  const statesOf = (el: Element, role: string): Record<string, string> | undefined => {
    const s: Record<string, string> = {};
    const attr = (n: string) => el.getAttribute(n);
    if (el.localName === "input" && ((el as HTMLInputElement).type === "checkbox" || (el as HTMLInputElement).type === "radio")) {
      const input = el as HTMLInputElement;
      s.checked = input.indeterminate ? "mixed" : String(input.checked);
    } else if (attr("aria-checked") !== null) {
      s.checked = attr("aria-checked")!;
    }
    if (attr("aria-selected") !== null && ["tab", "option", "treeitem", "row", "gridcell"].includes(role)) s.selected = attr("aria-selected")!;
    if (attr("aria-expanded") !== null) s.expanded = attr("aria-expanded")!;
    else if (el.localName === "summary" && el.parentElement?.localName === "details") {
      s.expanded = String((el.parentElement as HTMLDetailsElement).open);
    }
    if (attr("aria-pressed") !== null) s.pressed = attr("aria-pressed")!;
    let disabled = attr("aria-disabled") === "true";
    try {
      disabled = disabled || el.matches(":disabled");
    } catch {
      // :disabled unsupported here
    }
    if (disabled) s.disabled = "true";
    if (attr("aria-invalid") && attr("aria-invalid") !== "false") s.invalid = "true";
    return Object.keys(s).length > 0 ? s : undefined;
  };
  const visibleBox = (el: Element): DOMRect | null => {
    const v = el as Element & { checkVisibility?: (o?: object) => boolean };
    if (v.checkVisibility) {
      if (!v.checkVisibility({ visibilityProperty: true })) return null;
    } else if (el.getClientRects().length === 0) {
      return null;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  };

  // Candidates: the document, plus open shadow roots (the Hermes overlay's root is closed).
  const roots: Array<Document | ShadowRoot> = [document];
  const all = document.getElementsByTagName("*");
  for (let i = 0; i < all.length && i < 50_000; i++) {
    const sr = (all[i] as Element).shadowRoot;
    if (sr) roots.push(sr);
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const els: ProbeElement[] = [];
  const visible: number[] = [];
  let capped = false;
  let seen = 0;
  const describe = (el: Element, role: string, r: DOMRect): ProbeElement => {
    const live = LIVE.has(role);
    const out: ProbeElement = {
      id: idFor(el),
      role,
      name: clip(nameOf(el, role), live ? 150 : 100),
      box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
    };
    const value = valueOf(el, role);
    if (value !== undefined) out.value = clip(value, 80);
    const s = statesOf(el, role);
    if (s) out.s = s;
    return out;
  };
  const listed = new Set<number>();
  for (const root of roots) {
    for (const el of Array.from(root.querySelectorAll(SELECTOR))) {
      if (seen >= maxCandidates) {
        capped = true;
        break;
      }
      const role = roleOf(el);
      if (!role) continue;
      seen++;
      if (el.closest('[aria-hidden="true"],[inert],[data-hermes-overlay]')) continue;
      const r = visibleBox(el);
      if (!r) continue;
      const id = idFor(el);
      visible.push(id);
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
      if (els.length >= maxDetails) {
        capped = true;
        continue;
      }
      els.push(describe(el, role, r));
      listed.add(id);
    }
  }
  for (const id of opts.include ?? []) {
    if (listed.has(id)) continue;
    const el = st.els.get(id)?.deref();
    if (!el || !el.isConnected) continue;
    const role = roleOf(el) ?? el.localName;
    const r = el.getBoundingClientRect();
    if (!visibleBox(el)) continue;
    els.push({ ...describe(el, role, r), out: true });
  }

  let active: Element | null = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  let focus: ProbeElement | undefined;
  if (active && active !== document.body && active !== document.documentElement) {
    const role = roleOf(active) ?? active.localName;
    focus = describe(active, role, active.getBoundingClientRect());
  }

  return {
    token: st.token,
    url: location.href,
    title: document.title,
    scroll: [Math.round(window.scrollX), Math.round(window.scrollY)],
    viewport: [vw, vh],
    els,
    visible,
    ...(focus ? { focus } : {}),
    ...(capped ? { capped: true as const } : {}),
  };
}

/** The probe as a Runtime.evaluate expression (Chrome, main world). */
export function effectsProbeExpression(opts: ProbeOptions): string {
  return `(${effectsProbe.toString()})(${JSON.stringify(opts)})`;
}

/**
 * Runs in the page (Runtime.evaluate, main world): the elements behind probe
 * ids, as an array (null for gone ones), so the driver can look up their
 * DOM nodes. Self-contained.
 */
export function probeElements(ids: number[]): Array<Element | null> {
  const store = (globalThis as unknown as Record<symbol, { els: Map<number, WeakRef<Element>> } | undefined>)[
    Symbol.for("hermes.effects")
  ];
  return ids.map((id) => store?.els.get(id)?.deref() ?? null);
}

/**
 * Runs in the page with `this` = an element (Runtime.callFunctionOn): its
 * probe id, assigning one if the probe never saw it. Self-contained.
 */
export function probeIdOf(this: Element): number | null {
  const KEY = Symbol.for("hermes.effects");
  const g = globalThis as unknown as Record<symbol, unknown>;
  type Store = { token: string; next: number; ids: WeakMap<Element, number>; els: Map<number, WeakRef<Element>> };
  let store = g[KEY] as Store | undefined;
  if (!store) {
    store = {
      token: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      next: 1,
      ids: new WeakMap(),
      els: new Map(),
    };
    Object.defineProperty(g, KEY, { value: store, configurable: true });
  }
  let id = store.ids.get(this);
  if (id === undefined) {
    id = store.next++;
    store.ids.set(this, id);
  }
  store.els.set(id, new WeakRef(this));
  return id;
}
