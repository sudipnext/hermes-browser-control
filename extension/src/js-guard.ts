// The js tool's read-only guard: patched copies of the DOM, network and
// navigation APIs that refuse (read mode) or note (write mode) calls that
// change the page.
//
// Chrome runs read-mode code in an isolated world (Page.createIsolatedWorld).
// That world has its own copies of the DOM prototypes, so the guard stays
// installed there for good and the page's own scripts never see it. Firefox
// can't eval in a content script (the add-on CSP), so its js runs in the page
// world: the guard is installed for the length of one call and only stops
// code whose stack carries that call's tag (the agent's code, via
// //# sourceURL), so the page's own scripts keep working meanwhile. Write mode
// uses the same patches in the page world to report clicks and typing.

/** Prefix of the //# sourceURL tag on the agent's code; the call id follows. */
export const JS_TAG_PREFIX = "hermes-js-";

export type JsGuardMode = "read" | "write";

/** What one js call tried: blocked (read mode) or did (write mode). */
export interface JsGuardReport {
  /** Calls refused in read mode, e.g. "HTMLElement.click()". */
  blocked: string[];
  /** Kinds of page actions done in write mode: click, type, submit, focus, navigate, scroll. */
  acted: string[];
  /** A navigation the guard saw but could not cancel. */
  uncancelled?: string;
}

export interface JsGuardController {
  begin(id: string, mode: JsGuardMode, ttlMs: number): true;
  end(id: string): JsGuardReport;
}

/** The //# sourceURL line that tags a call's code. */
export function jsTag(id: string): string {
  return `\n//# sourceURL=${JS_TAG_PREFIX}${id}`;
}

/** A Runtime.evaluate expression: install (once) and begin a guarded call. */
export function guardBeginExpression(key: string, persistent: boolean, id: string, mode: JsGuardMode, ttlMs: number): string {
  return `(${installJsGuard.toString()})(${JSON.stringify(key)}, ${persistent}) && globalThis[${JSON.stringify(key)}].begin(${JSON.stringify(id)}, ${JSON.stringify(mode)}, ${Math.round(ttlMs)})`;
}

/** A Runtime.evaluate expression: end a guarded call and return its JsGuardReport. */
export function guardEndExpression(key: string, id: string): string {
  return `globalThis[${JSON.stringify(key)}] ? globalThis[${JSON.stringify(key)}].end(${JSON.stringify(id)}) : null`;
}

/** The kind of page action an API is, for write mode's hint. */
type Kind = "click" | "type" | "submit" | "focus" | "navigate" | "scroll" | "dom" | "network" | "other";

/**
 * Runs in the page (stringified for Runtime.evaluate, or passed to
 * scripting.executeScript, so it must not use anything from outside):
 * set up this realm's guard controller at globalThis[key], once.
 *
 * persistent: patches stay installed and refuse every guarded call, tagged or
 * not (an isolated world only runs the agent's code). Otherwise patches are
 * installed while a call runs and only act on code tagged with a live call.
 * Returns true when the controller is there.
 */
export function installJsGuard(key: string, persistent: boolean): boolean {
  type Fn = (this: unknown, ...args: unknown[]) => unknown;
  type Session = { mode: "read" | "write"; blocked: string[]; acted: string[]; uncancelled?: string; timer?: unknown };
  interface Patch {
    target: object;
    name: PropertyKey;
    original: PropertyDescriptor;
    replacement: PropertyDescriptor;
  }
  const root = globalThis as unknown as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(root, key)) return true;

  const O = Object;
  const defineProperty = O.defineProperty;
  const getDescriptor = O.getOwnPropertyDescriptor;
  const getNames = O.getOwnPropertyNames;
  const apply = Reflect.apply;
  const ErrorCtor = Error;
  const limits = Error as unknown as { stackTraceLimit?: number };
  const hasLimit = "stackTraceLimit" in limits;
  const setTimer = setTimeout;
  const clearTimer = clearTimeout;
  const TAG = /hermes-js-([A-Za-z0-9_]+)/g;

  const live = new Map<string, Session>();
  const patches: Patch[] = [];
  /** Realms patched so far, by their Node constructor (a frame that navigates gets a new one). */
  const realms = new WeakSet<object>();
  let installed = false;

  function stack(): string {
    if (!hasLimit) return String(new ErrorCtor().stack ?? "");
    const limit = limits.stackTraceLimit;
    limits.stackTraceLimit = Infinity;
    try {
      return String(new ErrorCtor().stack ?? "");
    } finally {
      limits.stackTraceLimit = limit;
    }
  }

  /**
   * Whose code is on the stack: a live call's session, "agent" for code
   * tagged by a call that has ended, or undefined for untagged code.
   */
  function tagged(): Session | "agent" | undefined {
    const s = stack();
    TAG.lastIndex = 0;
    let found: "agent" | undefined;
    for (let m = TAG.exec(s); m; m = TAG.exec(s)) {
      const session = live.get(m[1]!);
      if (session) return session;
      found = "agent";
    }
    return found;
  }

  /**
   * Who is calling a guarded API. In an isolated world only the agent's code
   * runs, so it's always the agent ("agent" between calls); in the page's
   * world only a live call's code counts, the rest is the page's (undefined).
   */
  function caller(): Session | "agent" | undefined {
    if (persistent) return live.size > 0 ? (tagged() ?? "agent") : "agent";
    if (live.size === 0) return undefined;
    const who = tagged();
    return typeof who === "object" ? who : undefined;
  }

  function readOnlyError(api: string): Error {
    const err = new ErrorCtor(
      `js is read-only by default: ${api} was blocked and nothing changed. Use click, type, form_input or navigate ` +
        `(by target or ref), or pass mode: "write".`,
    );
    err.name = "ReadOnlyError";
    return err;
  }

  /**
   * A guarded call is about to change the page: throw in read mode, note it
   * in write mode. Untagged code passes (the page's own scripts), except in a
   * persistent (isolated) world.
   */
  function check(api: string, kind: Kind): void {
    const who = caller();
    if (who === undefined && !persistent) return;
    const session = typeof who === "object" ? who : undefined;
    const mode = session ? session.mode : "read";
    if (mode === "write") {
      if (session && !session.acted.includes(kind)) session.acted.push(kind);
      return;
    }
    if (session && session.blocked.length < 20 && !session.blocked.includes(api)) session.blocked.push(api);
    throw readOnlyError(api);
  }

  function isNode(v: unknown): v is Node {
    return typeof v === "object" && v !== null && typeof (v as Node).nodeType === "number" && "isConnected" in (v as object);
  }

  /** A node in a live document (not a detached element or a DOMParser document). */
  function inPage(v: unknown): boolean {
    if (!isNode(v) || !v.isConnected) return false;
    const doc = (v.ownerDocument ?? v) as Document;
    return !!doc.defaultView;
  }

  /** Does a call on `self` with `args` touch the page? */
  const touchesNodes = (self: unknown, args: unknown[]): boolean => inPage(self) || args.some(inPage);
  const always = (): boolean => true;

  function add(target: object, name: PropertyKey, original: PropertyDescriptor, replacement: PropertyDescriptor): void {
    patches.push({ target, name, original, replacement });
    if (installed) {
      try {
        defineProperty(target, name, replacement);
      } catch {
        // Non-configurable on this realm: leave it.
      }
    }
  }

  function method(
    target: object | undefined,
    name: string,
    api: string,
    kind: Kind | ((args: unknown[]) => Kind),
    affects: (self: unknown, args: unknown[]) => boolean = touchesNodes,
  ): void {
    if (!target) return;
    const original = getDescriptor(target, name);
    if (!original || typeof original.value !== "function" || !original.configurable) return;
    const fn = original.value as Fn;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      if (affects(this, args)) check(api, typeof kind === "function" ? kind(args) : kind);
      return apply(fn, this, args);
    };
    add(target, name, original, { ...original, value: wrapped });
  }

  function setter(target: object, name: string, api: string, kind: Kind, affects: (self: unknown) => boolean): void {
    const original = getDescriptor(target, name);
    if (!original || typeof original.set !== "function" || !original.configurable) return;
    const set = original.set as Fn;
    const wrapped = function (this: unknown, value: unknown): unknown {
      if (affects(this)) check(api, kind);
      return apply(set, this, [value]);
    };
    add(target, name, original, { ...original, set: wrapped });
  }

  const TYPE_SETTERS = new Set(["value", "checked", "selected", "selectedIndex", "valueAsNumber", "valueAsDate", "indeterminate", "files", "defaultValue", "defaultChecked"]);
  const SCROLL_SETTERS = new Set(["scrollTop", "scrollLeft"]);
  const EVENT_KINDS: Record<string, Kind> = {
    click: "click",
    dblclick: "click",
    mousedown: "click",
    mouseup: "click",
    pointerdown: "click",
    pointerup: "click",
    contextmenu: "click",
    input: "type",
    change: "type",
    beforeinput: "type",
    keydown: "type",
    keyup: "type",
    keypress: "type",
    submit: "submit",
    focus: "focus",
    focusin: "focus",
  };
  const NODE_PROTOS = /^(?:HTML|SVG|MathML)\w*Element$|^(?:Node|Element|CharacterData|Text|Comment|CDATASection|ProcessingInstruction|Document|HTMLDocument|XMLDocument|DocumentFragment|ShadowRoot|DocumentType|Attr)$/;
  const OTHER_PROTOS = /^(?:CSSStyleDeclaration|CSS2Properties|CSSStyleProperties|CSSStyleSheet|StyleSheet|DOMTokenList|History|Navigation|Selection|Range)$/;

  /** Patch one realm (a window): this one, or a same-origin frame reached from it. */
  function patchRealm(g: Record<string, unknown>): void {
    const brand = (getDescriptor(g, "Node")?.value as object | undefined) ?? g;
    if (realms.has(brand)) return;
    realms.add(brand);
    const proto = (name: string): object | undefined => {
      const ctor = getDescriptor(g, name)?.value as unknown;
      return typeof ctor === "function" ? ((ctor as { prototype?: object }).prototype ?? undefined) : undefined;
    };

    // Every setter of the DOM's interfaces: innerHTML, textContent, value,
    // checked, id, className, onclick, style, cookie, title, scrollTop...
    for (const name of getNames(g)) {
      const node = NODE_PROTOS.test(name);
      if (!node && !OTHER_PROTOS.test(name)) continue;
      const p = proto(name);
      if (!p) continue;
      for (const prop of getNames(p)) {
        const kind: Kind = TYPE_SETTERS.has(prop) ? "type" : SCROLL_SETTERS.has(prop) ? "scroll" : "dom";
        setter(p, prop, `setting ${name}.${prop}`, kind, node ? inPage : always);
      }
    }

    const call = (iface: string, names: string[], kind: Kind | ((args: unknown[]) => Kind), affects?: (self: unknown, args: unknown[]) => boolean) => {
      const p = proto(iface);
      for (const n of names) method(p, n, `${iface}.${n}()`, kind, affects);
    };
    const eventKind = (args: unknown[]): Kind => EVENT_KINDS[String((args[0] as Event | undefined)?.type)] ?? "other";
    call("EventTarget", ["dispatchEvent"], eventKind, (self) => inPage(self) || self === g);
    call("Node", ["appendChild", "insertBefore", "removeChild", "replaceChild", "normalize"], "dom");
    call("Element", [
      "append", "prepend", "after", "before", "replaceWith", "remove", "replaceChildren", "moveBefore",
      "insertAdjacentElement", "insertAdjacentHTML", "insertAdjacentText", "setHTMLUnsafe", "setHTML",
      "setAttribute", "setAttributeNS", "removeAttribute", "removeAttributeNS", "toggleAttribute",
      "setAttributeNode", "setAttributeNodeNS", "removeAttributeNode", "attachShadow", "animate",
      "requestFullscreen", "requestPointerLock", "setPointerCapture",
    ], "dom");
    call("Element", ["scrollIntoView", "scrollIntoViewIfNeeded", "scroll", "scrollTo", "scrollBy"], "scroll");
    call("CharacterData", ["after", "before", "replaceWith", "remove", "appendData", "deleteData", "insertData", "replaceData"], "dom");
    call("Text", ["splitText"], "dom");
    call("DocumentType", ["after", "before", "replaceWith", "remove"], "dom");
    call("Document", ["append", "prepend", "replaceChildren", "moveBefore", "write", "writeln", "open", "close", "execCommand", "adoptNode"], "dom");
    call("DocumentFragment", ["append", "prepend", "replaceChildren", "moveBefore"], "dom");
    call("ShadowRoot", ["setHTMLUnsafe", "setHTML"], "dom");
    call("HTMLElement", ["click"], "click", always);
    call("HTMLElement", ["focus", "blur"], "focus", always);
    call("HTMLElement", ["showPopover", "hidePopover", "togglePopover"], "dom", always);
    call("SVGElement", ["focus", "blur"], "focus", always);
    call("MathMLElement", ["focus", "blur"], "focus", always);
    call("HTMLFormElement", ["submit", "requestSubmit", "reset"], "submit", always);
    call("HTMLInputElement", ["select", "setRangeText", "setSelectionRange", "stepUp", "stepDown", "showPicker", "setCustomValidity"], "type");
    call("HTMLTextAreaElement", ["select", "setRangeText", "setSelectionRange", "setCustomValidity"], "type");
    call("HTMLSelectElement", ["add", "remove", "showPicker", "setCustomValidity"], "type");
    call("HTMLDialogElement", ["show", "showModal", "close", "requestClose"], "dom");
    call("HTMLMediaElement", ["play", "pause", "load", "fastSeek"], "dom");
    call("HTMLTableElement", ["insertRow", "deleteRow", "createTHead", "deleteTHead", "createTFoot", "deleteTFoot", "createTBody", "createCaption", "deleteCaption"], "dom");
    call("HTMLTableRowElement", ["insertCell", "deleteCell"], "dom");
    call("HTMLTableSectionElement", ["insertRow", "deleteRow"], "dom");
    call("Range", ["deleteContents", "extractContents", "insertNode", "surroundContents"], "dom", (self) =>
      inPage((self as Range | null)?.commonAncestorContainer),
    );
    call("Selection", [
      "addRange", "removeRange", "removeAllRanges", "empty", "collapse", "setPosition", "collapseToStart",
      "collapseToEnd", "extend", "setBaseAndExtent", "selectAllChildren", "modify", "deleteFromDocument",
    ], "dom", always);
    call("DOMTokenList", ["add", "remove", "toggle", "replace"], "dom", always);
    call("NamedNodeMap", ["setNamedItem", "setNamedItemNS", "removeNamedItem", "removeNamedItemNS"], "dom", always);
    call("CSSStyleDeclaration", ["setProperty", "removeProperty"], "dom", always);
    call("CSSStyleSheet", ["insertRule", "deleteRule", "addRule", "removeRule", "replace", "replaceSync"], "dom", always);
    call("StylePropertyMap", ["set", "append", "delete", "clear"], "dom", always);
    call("History", ["pushState", "replaceState", "back", "forward", "go"], "navigate", always);
    call("Navigation", ["navigate", "reload", "back", "forward", "traverseTo", "updateCurrentEntry"], "navigate", always);
    call("Storage", ["setItem", "removeItem", "clear"], "other", always);
    call("CookieStore", ["set", "delete"], "other", always);
    call("Navigator", ["sendBeacon"], "network", always);
    call("Clipboard", ["write", "writeText"], "other", always);
    call("WebSocket", ["send"], "network", always);
    for (const n of ["open", "close", "stop", "print", "alert", "confirm", "prompt", "focus", "blur", "postMessage", "moveTo", "moveBy", "resizeTo", "resizeBy"]) {
      method(g, n, `window.${n}()`, n === "open" ? "navigate" : "other", always);
    }
    for (const n of ["scroll", "scrollTo", "scrollBy"]) method(g, n, `window.${n}()`, "scroll", always);

    // dataset entries, and Chrome's inline style properties (el.style.color),
    // are named properties, not accessors, so nothing above sees them being
    // set: hand out a proxy that does, one per object so identity holds.
    const styleProto = proto("CSSStyleDeclaration");
    const styleNamed = !!styleProto && !getDescriptor(styleProto, "color") && !proto("CSS2Properties") && !proto("CSSStyleProperties");
    {
      const proxies = new WeakMap<object, object>();
      const guarded = (target: object, label: string): object => {
        let proxy = proxies.get(target);
        if (proxy) return proxy;
        const methods = new Map<PropertyKey, Fn>();
        proxy = new Proxy(target, {
          get(t, prop) {
            const value = Reflect.get(t, prop, t) as unknown;
            if (typeof value !== "function") return value;
            let bound = methods.get(prop);
            if (!bound) {
              const fn = value as Fn;
              bound = function (this: unknown, ...args: unknown[]): unknown {
                return apply(fn, t, args);
              };
              methods.set(prop, bound);
            }
            return bound;
          },
          set(t, prop, value) {
            check(`setting ${label}.${String(prop)}`, "dom");
            return Reflect.set(t, prop, value, t);
          },
          deleteProperty(t, prop) {
            check(`deleting ${label}.${String(prop)}`, "dom");
            return Reflect.deleteProperty(t, prop);
          },
          defineProperty(t, prop, descriptor) {
            check(`setting ${label}.${String(prop)}`, "dom");
            return Reflect.defineProperty(t, prop, descriptor);
          },
        });
        proxies.set(target, proxy);
        return proxy;
      };
      for (const iface of ["HTMLElement", "SVGElement", "MathMLElement"]) {
        const p = proto(iface);
        for (const name of styleNamed ? ["style", "dataset"] : ["dataset"]) {
          const original = p && getDescriptor(p, name);
          if (!p || !original?.get || !original.configurable) continue;
          const get = original.get as Fn;
          const replacement: PropertyDescriptor = {
            ...original,
            get: function (this: unknown): unknown {
              const value = apply(get, this, []) as object | null;
              return value && inPage(this) ? guarded(value, name) : value;
            },
          };
          // Keep the setter patched above (el.style = "...").
          const patched = patches.find((x) => x.target === p && x.name === name);
          if (patched) {
            patched.replacement = { ...patched.replacement, get: replacement.get };
            continue;
          }
          add(p, name, original, replacement);
        }
      }
    }

    // fetch and XMLHttpRequest: GET and HEAD only.
    const safe = (m: unknown) => /^(?:GET|HEAD)$/i.test(String(m ?? "GET"));
    const fetchDescriptor = getDescriptor(g, "fetch");
    if (fetchDescriptor && typeof fetchDescriptor.value === "function" && fetchDescriptor.configurable) {
      const fetch = fetchDescriptor.value as Fn;
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const [input, init] = args as [unknown, { method?: unknown } | undefined];
        let m = init && typeof init === "object" ? init.method : undefined;
        if (m === undefined && input && typeof input === "object" && "method" in input) m = (input as { method: unknown }).method;
        if (!safe(m)) check(`fetch() with method ${String(m).toUpperCase()}`, "network");
        return apply(fetch, this, args);
      };
      add(g, "fetch", fetchDescriptor, { ...fetchDescriptor, value: wrapped });
    }
    const xhr = proto("XMLHttpRequest");
    const open = xhr && getDescriptor(xhr, "open");
    if (xhr && open && typeof open.value === "function" && open.configurable) {
      const fn = open.value as Fn;
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        if (!safe(args[0])) check(`XMLHttpRequest.open() with method ${String(args[0]).toUpperCase()}`, "network");
        return apply(fn, this, args);
      };
      add(xhr, "open", open, { ...open, value: wrapped });
    }

    // Same-origin frames have their own prototypes: patch them when reached.
    for (const iface of ["HTMLIFrameElement", "HTMLFrameElement", "HTMLObjectElement"]) {
      const p = proto(iface);
      for (const name of ["contentWindow", "contentDocument"]) {
        const original = p && getDescriptor(p, name);
        if (!p || !original?.get || !original.configurable) continue;
        const get = original.get as Fn;
        const wrapped = function (this: unknown): unknown {
          const value = apply(get, this, []) as { defaultView?: unknown } | null;
          try {
            const win = (name === "contentWindow" ? value : value?.defaultView) as Record<string, unknown> | null | undefined;
            if (win && (installed || persistent)) {
              patchRealm(win);
            }
          } catch {
            // Cross-origin: nothing to patch, and nothing reachable.
          }
          return value;
        };
        add(p, name, original, { ...original, get: wrapped });
      }
    }

    // location.href = ..., location.assign() and friends can't be patched
    // (unforgeable): cancel the navigation they start instead.
    let nav: EventTarget | undefined;
    try {
      nav = (g as { navigation?: EventTarget }).navigation;
    } catch {
      nav = undefined;
    }
    if (nav && typeof nav.addEventListener === "function") {
      nav.addEventListener("navigate", (event) => {
        if (!installed && !persistent) return;
        // Navigations start from the page and the user too (the event reaches
        // every world): only the agent's code, found by its tag, is stopped.
        const who = tagged();
        if (who === undefined || (who === "agent" && !persistent)) return;
        const session = typeof who === "object" ? who : undefined;
        const e = event as Event & { destination?: { url?: string }; cancelable: boolean };
        if (session?.mode === "write") {
          if (!session.acted.includes("navigate")) session.acted.push("navigate");
          return;
        }
        const api = `navigating to ${String(e.destination?.url ?? "another page")}`;
        if (e.cancelable) e.preventDefault();
        else if (session) session.uncancelled = api;
        if (session && !session.blocked.includes(api)) session.blocked.push(api);
      });
    }
  }

  function install(): void {
    if (installed) return;
    installed = true;
    for (const p of patches) {
      try {
        defineProperty(p.target, p.name, p.replacement);
      } catch {
        // Leave this one.
      }
    }
  }

  function uninstall(): void {
    if (!installed || persistent) return;
    installed = false;
    for (const p of patches) {
      const now = getDescriptor(p.target, p.name);
      // Only undo our own patch (the page may have replaced it since).
      const ours = now && (now.value === p.replacement.value && now.get === p.replacement.get && now.set === p.replacement.set);
      if (!ours) continue;
      try {
        defineProperty(p.target, p.name, p.original);
      } catch {
        // Leave it.
      }
    }
  }

  function end(id: string): { blocked: string[]; acted: string[]; uncancelled?: string } {
    const session = live.get(id);
    live.delete(id);
    if (live.size === 0) uninstall();
    if (!session) return { blocked: [], acted: [] };
    clearTimer(session.timer as ReturnType<typeof setTimeout>);
    return {
      blocked: session.blocked.slice(),
      acted: session.acted.slice(),
      ...(session.uncancelled ? { uncancelled: session.uncancelled } : {}),
    };
  }

  const controller = O.freeze({
    begin(id: string, mode: "read" | "write", ttlMs: number): true {
      const session: Session = { mode: mode === "write" ? "write" : "read", blocked: [], acted: [] };
      // A call whose end never comes (the tab hung, the reply was lost) lets go on its own.
      session.timer = setTimer(() => end(id), ttlMs);
      live.set(id, session);
      install();
      return true;
    },
    end,
  });

  patchRealm(root);
  if (persistent) install();
  defineProperty(root, key, { value: controller, configurable: false, enumerable: false, writable: false });
  return true;
}
