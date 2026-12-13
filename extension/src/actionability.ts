// Actionability: the checks before acting on a target, run inside the page.
// checkActionable is serialised for Chrome (Runtime.callFunctionOn) and
// imported by the Firefox page agent, so it must stay self-contained: no
// imports, no module-level helpers.

/** CSS-pixel rectangle in top-level viewport coordinates. */
export interface ActionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Actionability =
  | {
      ok: true;
      /** The point to act at: the visible part's centre, top-level viewport CSS px. */
      x: number;
      y: number;
      box: ActionBox;
    }
  | { ok: false; reason: "gone" | "hidden" | "disabled" | "moving" | "offscreen" | "covered"; detail: string };

export interface ActionabilityOptions {
  /** Scroll it into view (centred) when it isn't fully in the viewport. */
  scroll: boolean;
  /** Pointer action: also require enabled and not covered at the point. */
  pointer: boolean;
  /** Attribute marking the Hermes overlay host, which never counts as covering. */
  overlayAttribute: string;
}

/**
 * `node` is the element (or a text node: its own box is used, the element
 * holding it is checked). Scrolls it into view, then requires it visible,
 * enabled, still (the same box over two animation frames) and, for pointer
 * actions, the topmost element at the point to be it or inside it.
 */
export async function checkActionable(node: Node, opts: ActionabilityOptions): Promise<Actionability> {
  const isText = node.nodeType === 3;
  const el = (isText ? node.parentElement : node) as Element | null;
  if (!el || !el.isConnected || !node.isConnected) return { ok: false, reason: "gone", detail: "it is no longer in the page" };
  const doc = el.ownerDocument;
  const win = doc.defaultView ?? window;

  const describe = (e: Element): string => {
    let s = e.localName;
    if (e.id) s += `#${e.id}`;
    const cls = typeof (e as HTMLElement).className === "string" ? (e as HTMLElement).className.trim().split(/\s+/).slice(0, 2) : [];
    if (cls.length && cls[0]) s += `.${cls.join(".")}`;
    const role = e.getAttribute("role");
    if (role) s += `[role=${role}]`;
    const label = e.getAttribute("aria-label");
    const text = (label ?? (e as HTMLElement).innerText ?? e.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) s += ` "${text.length > 50 ? `${text.slice(0, 49)}…` : text}"`;
    return `<${s}>`;
  };

  const rectOf = (): DOMRect => {
    if (isText) {
      const range = doc.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    }
    return el.getBoundingClientRect();
  };

  const viewport = () => ({
    width: doc.documentElement.clientWidth || win.innerWidth,
    height: doc.documentElement.clientHeight || win.innerHeight,
  });

  const visible = (): string | null => {
    const style = win.getComputedStyle(el);
    if (style.visibility === "hidden" || style.visibility === "collapse") return "it is invisible (visibility: hidden)";
    const check = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
    if (typeof check === "function" && !check.call(el, { visibilityProperty: true })) return "it is not rendered (display: none, or inside a hidden element)";
    const r = rectOf();
    if (r.width <= 0 || r.height <= 0) return "it has no size";
    return null;
  };

  const frame = () =>
    new Promise<void>((resolve) => {
      if (doc.visibilityState === "hidden") {
        // Hidden tabs run no frames and throttle timers: a plain task is enough there.
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(0);
        return;
      }
      // Background tabs don't run animation frames; don't wait for one forever.
      const timer = win.setTimeout(resolve, 50);
      win.requestAnimationFrame(() => {
        win.clearTimeout(timer);
        resolve();
      });
    });

  let problem = visible();
  if (problem) return { ok: false, reason: "hidden", detail: problem };

  if (opts.pointer) {
    const control = el.closest("button, input, select, textarea, option, optgroup, fieldset");
    if (control && control.matches(":disabled")) return { ok: false, reason: "disabled", detail: "it is disabled" };
    if (el.closest("[aria-disabled=true]")) return { ok: false, reason: "disabled", detail: "it is disabled (aria-disabled)" };
  }

  if (opts.scroll) {
    const r = rectOf();
    const vp = viewport();
    if (r.top < 0 || r.left < 0 || r.bottom > vp.height || r.right > vp.width) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
    }
  }

  // Stable: the same box over two animation frames (a few tries for transitions).
  let rect = rectOf();
  let still = false;
  for (let i = 0; i < 6 && !still; i++) {
    await frame();
    await frame();
    const next = rectOf();
    still =
      Math.abs(next.x - rect.x) < 0.5 &&
      Math.abs(next.y - rect.y) < 0.5 &&
      Math.abs(next.width - rect.width) < 0.5 &&
      Math.abs(next.height - rect.height) < 0.5;
    rect = next;
  }
  if (!still) return { ok: false, reason: "moving", detail: "it keeps moving (an animation or a layout that doesn't settle)" };
  problem = visible();
  if (problem) return { ok: false, reason: "hidden", detail: problem };

  const vp = viewport();
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, vp.width);
  const bottom = Math.min(rect.bottom, vp.height);
  if (right <= left || bottom <= top) return { ok: false, reason: "offscreen", detail: "it is outside the viewport and couldn't be scrolled into view" };
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;

  if (opts.pointer) {
    const list = doc.elementsFromPoint(cx, cy);
    let hit: Element | null = list.find((e) => !e.closest(`[${opts.overlayAttribute}]`)) ?? null;
    for (let i = 0; hit && i < 20; i++) {
      const inner: Element | null = hit.shadowRoot ? hit.shadowRoot.elementFromPoint(cx, cy) : null;
      if (!inner || inner === hit) break;
      hit = inner;
    }
    let inside = false;
    for (let n: Node | null = hit; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) {
      if (n === el) {
        inside = true;
        break;
      }
    }
    // A label over its own (restyled) control activates it: not covered.
    if (!inside && hit) {
      const label = hit.closest("label") as HTMLLabelElement | null;
      if (label && (label.control === el || label.contains(el))) inside = true;
    }
    if (!inside) {
      return {
        ok: false,
        reason: "covered",
        detail: hit ? `${describe(hit)} is on top of it at that point` : "nothing in the page is at its centre",
      };
    }
  }

  // Top-level coordinates: add the offsets of same-origin frames around it.
  let ox = 0;
  let oy = 0;
  let w: Window | null = win;
  for (let i = 0; w && i < 20; i++) {
    let fe: Element | null = null;
    try {
      fe = w.frameElement;
    } catch {
      fe = null;
    }
    if (!fe) break;
    const r = fe.getBoundingClientRect();
    const style = fe.ownerDocument.defaultView?.getComputedStyle(fe);
    ox += r.left + (fe as HTMLElement).clientLeft + parseFloat(style?.paddingLeft ?? "0");
    oy += r.top + (fe as HTMLElement).clientTop + parseFloat(style?.paddingTop ?? "0");
    w = fe.ownerDocument.defaultView;
  }
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    ok: true,
    x: round(cx + ox),
    y: round(cy + oy),
    box: { x: round(rect.left + ox), y: round(rect.top + oy), width: round(rect.width), height: round(rect.height) },
  };
}
