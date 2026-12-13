// The in-page overlay, injected with chrome.scripting into tabs the agent
// controls (top frame only). Everything renders inside a closed shadow root
// on a fixed, full-viewport host with pointer-events: none at the top
// z-index, so page CSS can't reach it and it doesn't intercept the page's
// input; only the control bar takes clicks, and only the user's: the agent's
// own mouse events pass through it (see OverlayManager.passthrough). The host
// is aria-hidden, and read_page also drops its subtree (Chrome ignores
// aria-hidden while a control inside has focus). The service worker hides the
// host (display: none) while it captures a screenshot, so none of this shows
// up in what the agent sees.
//
//   - agent pointer: travels to each pointer event along a planned path
//     (motion.ts: log-of-distance duration, gentle curve, small overshoot,
//     slight tilt), then ripples on a click or trails a drag. It answers the
//     pointer message on arrival, so the input lands with it; at once when
//     the tab isn't visible or the user prefers reduced motion.
//   - control bar: "Hermes is controlling this tab" (then the task label,
//     and "· All sites allowed" while that setting is on), what the agent is
//     doing right now, Take over, Pause/Resume, Stop. Taken over: "You have
//     control" and Resume.
//   - request_user: the bar shows the agent's request with Done and Cancel.
//   - user input: the user's own (trusted) clicks and key presses in the page
//     are reported, so the background can tell a takeover; only events
//     outside the bar.
//   - glow: a soft border around the viewport while a request is running
//   - site approval prompt: the bar asks to allow the agent on this origin
//     (Allow once / Always allow / Deny); only real user clicks count.
// Light and dark follow the page's prefers-color-scheme.
import {
  APPROVAL_DECISION_MESSAGE_TYPE,
  CONTROL_MESSAGE_TYPE,
  OVERLAY_HOST_ATTRIBUTE,
  USER_INPUT_MESSAGE_TYPE,
  USER_REQUEST_ANSWER_MESSAGE_TYPE,
  OVERLAY_PASSTHROUGH_MESSAGE_TYPE,
  OVERLAY_STATE_MESSAGE_TYPE,
  OVERLAY_VISIBILITY_MESSAGE_TYPE,
  POINTER_MESSAGE_TYPE,
  type ApprovalDecision,
  type ApprovalDecisionMessage,
  type ApprovalRequest,
  type ControlAction,
  type ControlMessage,
  type OverlayPassthroughMessage,
  type OverlayStateMessage,
  type OverlayVisibilityMessage,
  type PointerMessage,
  type UserInputMessage,
  type UserRequestAnswerMessage,
} from "@hermes-browser-control/shared";
// Inlined as markup by the build (see build.mjs).
import ICON from "../icons/icon-16.svg";
import { planMotion, type Point } from "./motion.js";

const HOST_ATTRIBUTE = OVERLAY_HOST_ATTRIBUTE;
/** Answer a pointer message this long after the planned arrival at the latest. */
const ARRIVAL_SLACK_MS = 40;

const STYLE = `
:host {
  all: initial;
  --accent: #f57c1f;
  --accent-soft: rgba(245, 124, 31, 0.35);
  --surface: rgba(255, 255, 255, 0.97);
  --text: #1f1f1f;
  --muted: #5f6368;
  --line: rgba(0, 0, 0, 0.08);
  --btn: rgba(0, 0, 0, 0.06);
  --btn-hover: rgba(0, 0, 0, 0.11);
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.12), 0 8px 28px rgba(0, 0, 0, 0.18);
  --stop: #d93025;
  --stop-hover: #c5221f;
  --allow: #1a73e8;
  --allow-hover: #1765cc;
  --paused: #f9ab00;
  --asking: #1a73e8;
  --font: 500 13px/18px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :host {
    --surface: rgba(41, 42, 45, 0.97);
    --text: #e8eaed;
    --muted: #9aa0a6;
    --line: rgba(255, 255, 255, 0.1);
    --btn: rgba(255, 255, 255, 0.1);
    --btn-hover: rgba(255, 255, 255, 0.17);
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.4), 0 8px 28px rgba(0, 0, 0, 0.5);
    --stop: #e2483d;
    --stop-hover: #ee675c;
    --allow: #4c8df6;
    --allow-hover: #6aa1f8;
    --asking: #8ab4f8;
  }
}
* { box-sizing: border-box; }

/* Glow: a soft ring around the viewport while a request runs. */
.glow {
  position: fixed; inset: 0; pointer-events: none; opacity: 0;
  transition: opacity 300ms ease;
  box-shadow: inset 0 0 0 2px var(--accent), inset 0 0 32px 4px var(--accent-soft);
}
.glow.on { opacity: 1; animation: breathe 2.4s ease-in-out infinite; }
@keyframes breathe { 50% { opacity: 0.55; } }

/* Pointer: the outer box moves (translate), the inner one tilts about the tip. */
.pointer {
  position: fixed; left: 0; top: 0; width: 24px; height: 24px; pointer-events: none;
  /* The arrow's tip is at (3, 2) in its box: put it on the event point. */
  margin: -2px 0 0 -3px;
  opacity: 0; transition: opacity 160ms ease;
  will-change: transform;
}
.pointer.shown { opacity: 1; }
.tilt { width: 24px; height: 24px; transform-origin: 3px 2px; }
.pointer svg {
  display: block; width: 24px; height: 24px; overflow: visible;
  filter: drop-shadow(0 1px 1.5px rgba(0, 0, 0, 0.35)) drop-shadow(0 3px 6px rgba(0, 0, 0, 0.18));
}

/* Click: a filled pulse and an expanding ring at the tip. */
.ripple, .ripple-ring {
  position: fixed; left: 0; top: 0; width: 32px; height: 32px; margin: -16px 0 0 -16px;
  border-radius: 50%; pointer-events: none;
}
.ripple { background: var(--accent-soft); animation: pulse 420ms ease-out forwards; }
.ripple-ring { border: 2px solid var(--accent); animation: ring 560ms cubic-bezier(0.2, 0.7, 0.3, 1) forwards; }
@keyframes pulse { from { transform: var(--at) scale(0.3); opacity: 0.9; } to { transform: var(--at) scale(1); opacity: 0; } }
@keyframes ring { from { transform: var(--at) scale(0.25); opacity: 1; } to { transform: var(--at) scale(1.5); opacity: 0; } }

/* Drag: a line that follows the pointer, then fades. */
.trail {
  position: fixed; left: 0; top: 0; height: 4px; margin-top: -2px; border-radius: 2px;
  transform-origin: 0 50%; pointer-events: none;
  background: linear-gradient(90deg, rgba(245, 124, 31, 0.1), var(--accent));
  box-shadow: 0 0 6px var(--accent-soft);
}
.trail-start {
  position: fixed; left: 0; top: 0; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: 50%;
  pointer-events: none; background: var(--surface); border: 2px solid var(--accent);
}

/* Control bar. */
.bar {
  position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
  display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 4px 4px 4px 12px;
  border-radius: 999px; background: var(--surface); color: var(--text); font: var(--font);
  border: 1px solid var(--line); box-shadow: var(--shadow);
  pointer-events: auto; user-select: none; white-space: nowrap;
  animation: rise 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes rise { from { opacity: 0; transform: translate(-50%, 8px); } }
.logo { display: block; width: 16px; height: 16px; flex: none; }
.logo svg { display: block; width: 16px; height: 16px; }
.status { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dot { position: relative; flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
.bar.busy .dot::after {
  content: ""; position: absolute; inset: -4px; border-radius: 50%; border: 2px solid var(--accent);
  animation: ping 1.2s cubic-bezier(0, 0, 0.2, 1) infinite;
}
@keyframes ping { from { transform: scale(0.5); opacity: 0.9; } to { transform: scale(1.4); opacity: 0; } }
.bar.paused .dot { background: var(--paused); }
.label { font-weight: 600; }
.activity { color: var(--muted); max-width: 180px; overflow: hidden; text-overflow: ellipsis; }
.activity:empty { display: none; }
.activity::before { content: "· "; }
.actions { display: flex; gap: 4px; margin-left: 2px; }
button {
  all: unset; box-sizing: border-box; cursor: pointer; height: 32px; padding: 0 14px;
  display: inline-flex; align-items: center; gap: 6px; border-radius: 999px;
  font: 600 12.5px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: var(--text); background: var(--btn); transition: background 120ms ease;
}
button:hover { background: var(--btn-hover); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button.stop { background: var(--stop); color: #fff; }
button.stop::before { content: ""; width: 8px; height: 8px; border-radius: 1.5px; background: currentColor; }
button.stop:hover { background: var(--stop-hover); }
button.allow { background: var(--allow); color: #fff; }
button.allow:hover { background: var(--allow-hover); }

/* Asking to allow a site: room for the question and three answers. */
.bar.asking {
  white-space: normal; max-width: min(92vw, 640px); flex-wrap: wrap; justify-content: center;
  border-radius: 20px; padding: 10px 10px 10px 16px; row-gap: 8px;
}
.bar.asking .dot { background: var(--asking); }
.bar.asking .activity { display: none; }
.ask { display: none; gap: 4px; flex-wrap: wrap; justify-content: center; }
.bar.asking .ask { display: flex; }
.bar.asking .pause, .bar.asking .takeover, .bar.asking .req { display: none; }
.label { overflow: hidden; text-overflow: ellipsis; max-width: 60vw; }
.task { opacity: 0.75; }
.req { display: none; gap: 6px; }
.bar.requesting { white-space: normal; max-width: min(92vw, 640px); flex-wrap: wrap; justify-content: center; border-radius: 18px; padding: 10px 12px 10px 16px; }
.bar.requesting .label { font-weight: 600; max-width: none; }
.bar.requesting .dot { background: #8ab4f8; }
.bar.requesting .req { display: flex; }
.bar.requesting .pause, .bar.requesting .takeover { display: none; }
.bar.taken .dot { background: #81c995; }
.bar.taken .pause { display: none; }
button.allow { background: #1a73e8; }
button.allow:hover { background: #4285f4; }

@media (prefers-reduced-motion: reduce) {
  .glow.on, .bar, .bar.busy .dot::after { animation: none; }
  .ripple-ring { display: none; }
  .ripple { animation-duration: 300ms; }
}
`;

const ARROW = `<svg viewBox="0 0 24 24" aria-hidden="true">
<path d="M3 2 L3 18.6 L7.4 14.6 L10.4 21.3 L13.5 19.9 L10.6 13.4 L16.6 13.4 Z" fill="#f57c1f" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>
</svg>`;

function mount(): void {
  const g = globalThis as { __hermesOverlay?: boolean };
  if (g.__hermesOverlay) return;
  g.__hermesOverlay = true;

  const host = document.createElement("div");
  host.setAttribute(HOST_ATTRIBUTE, "");
  host.setAttribute("aria-hidden", "true");
  for (const [name, value] of [
    ["all", "initial"],
    ["position", "fixed"],
    ["inset", "0"],
    ["z-index", "2147483647"],
    ["pointer-events", "none"],
    ["display", "block"],
  ] as const) {
    host.style.setProperty(name, value, "important");
  }
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>${STYLE}</style>
<div class="glow"></div>
<div class="pointer"><div class="tilt">${ARROW}</div></div>
<div class="bar" role="toolbar">
  <span class="logo">${ICON}</span>
  <span class="status"><span class="dot"></span><span class="label">Hermes is controlling this tab</span><span class="activity"></span></span>
  <span class="ask">
    <button class="allow-once allow" type="button">Allow once</button>
    <button class="allow-always" type="button">Always allow this site</button>
    <button class="deny" type="button">Deny</button>
  </span>
  <span class="req">
    <button class="done allow" type="button">Done</button>
    <button class="cancel" type="button">Cancel</button>
  </span>
  <span class="actions">
    <button class="takeover" type="button" title="Take this tab over: Hermes stops acting in it until you press Resume">Take over</button>
    <button class="pause" type="button" title="Pause Hermes in every tab">Pause</button>
    <button class="stop" type="button" title="End Hermes's control of the browser">Stop</button>
  </span>
</div>`;
  const $ = <T extends Element>(selector: string) => root.querySelector(selector) as T;
  const glow = $<HTMLElement>(".glow");
  const pointer = $<HTMLElement>(".pointer");
  const tilt = $<HTMLElement>(".tilt");
  const bar = $<HTMLElement>(".bar");
  const label = $<HTMLElement>(".label");
  const activity = $<HTMLElement>(".activity");
  const pause = $<HTMLButtonElement>(".pause");
  const stop = $<HTMLButtonElement>(".stop");
  const takeover = $<HTMLButtonElement>(".takeover");

  let paused = false;
  let takenOver = false;
  let approval: ApprovalRequest | null = null;
  /** Where the pointer is headed (or rests). */
  let target: Point | null = null;
  /** The motion under way, if any. */
  let motion: Animation | null = null;
  let userRequest: { id: string; reason: string } | null = null;
  let last: { x: number; y: number } | null = null;
  /** Agent mouse events under way: the bar lets them through to the page. */
  let passthrough = 0;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

  // Clicking the bar leaves focus where it was (in the page), so the user's
  // Take over doesn't blur the field the agent is typing into.
  bar.addEventListener("mousedown", (event) => event.preventDefault());

  const control = (action: ControlAction) => {
    const message: ControlMessage = { type: CONTROL_MESSAGE_TYPE, action };
    chrome.runtime.sendMessage(message).catch(() => {});
  };
  pause.addEventListener("click", () => control(paused ? "resume" : "pause"));
  stop.addEventListener("click", () => control("stop"));
  // Only the user's own clicks hand control over or back.
  takeover.addEventListener("click", (event) => event.isTrusted && control(takenOver ? "handback" : "takeover"));
  const answer = (value: "done" | "cancelled") => (event: Event) => {
    if (!event.isTrusted || !userRequest) return;
    const message: UserRequestAnswerMessage = { type: USER_REQUEST_ANSWER_MESSAGE_TYPE, id: userRequest.id, answer: value };
    chrome.runtime.sendMessage(message).catch(() => {});
  };
  $<HTMLButtonElement>(".done").addEventListener("click", answer("done"));
  $<HTMLButtonElement>(".cancel").addEventListener("click", answer("cancelled"));

  // The user's own clicks and key presses in the page (not on the bar). The
  // agent's input is trusted too in Chrome; the background tells them apart
  // by timing.
  let lastReport = 0;
  const reportInput = (kind: UserInputMessage["kind"]) => (event: Event) => {
    if (!event.isTrusted || event.composedPath().includes(host)) return;
    const at = Date.now();
    if (at - lastReport < 250) return;
    lastReport = at;
    const message: UserInputMessage = { type: USER_INPUT_MESSAGE_TYPE, kind, at };
    chrome.runtime.sendMessage(message).catch(() => {});
  };
  const onPointer = reportInput("pointer");
  const onKey = reportInput("key");
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("keydown", onKey, true);
  const decide = (decision: ApprovalDecision) => (event: Event) => {
    // Only a real click from the user: not one the page synthesised.
    if (!event.isTrusted || !approval) return;
    const message: ApprovalDecisionMessage = { type: APPROVAL_DECISION_MESSAGE_TYPE, id: approval.id, decision };
    chrome.runtime.sendMessage(message).catch(() => {});
  };
  $<HTMLButtonElement>(".allow-once").addEventListener("click", decide("once"));
  $<HTMLButtonElement>(".allow-always").addEventListener("click", decide("always"));
  $<HTMLButtonElement>(".deny").addEventListener("click", decide("deny"));

  const attach = () => {
    if (!host.isConnected) document.documentElement.appendChild(host);
  };
  attach();
  // Keep the host in place if the page rewrites its document.
  const observer = new MutationObserver(attach);
  observer.observe(document.documentElement, { childList: true });

  const remove = () => {
    observer.disconnect();
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("keydown", onKey, true);
    host.remove();
    chrome.runtime.onMessage.removeListener(onMessage);
    g.__hermesOverlay = false;
  };

  const at = (x: number, y: number) => `translate(${x}px, ${y}px)`;

  /** Where the pointer is drawn now, mid-motion included; null before it first showed. */
  const position = (): Point | null => {
    if (!target) return null;
    if (motion?.playState !== "running") return target;
    const m = new DOMMatrixReadOnly(getComputedStyle(pointer).transform);
    return { x: m.m41, y: m.m42 };
  };

  const ripple = ({ x, y }: Point) => {
    for (const className of ["ripple", "ripple-ring"]) {
      const el = document.createElement("div");
      el.className = className;
      el.style.setProperty("--at", at(x, y));
      el.addEventListener("animationend", () => el.remove());
      root.appendChild(el);
    }
  };

  /** A line from `from` that grows to `to` in step with the pointer, then fades. */
  const trail = (from: Point, to: Point, duration: number) => {
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length < 1) return;
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const line = document.createElement("div");
    line.className = "trail";
    line.style.width = `${length}px`;
    const start = document.createElement("div");
    start.className = "trail-start";
    start.style.transform = at(from.x, from.y);
    root.append(line, start);
    const base = `${at(from.x, from.y)} rotate(${angle}rad)`;
    const grow = line.animate(
      [
        { transform: `${base} scaleX(0)`, opacity: 1, offset: 0 },
        { transform: `${base} scaleX(1)`, opacity: 1, offset: duration / (duration + 700) },
        { transform: `${base} scaleX(1)`, opacity: 0, offset: 1 },
      ],
      { duration: duration + 700, easing: "ease-out", fill: "forwards" },
    );
    const fade = start.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], {
      duration: duration + 700,
      fill: "forwards",
    });
    void grow.finished.then(() => line.remove(), () => line.remove());
    void fade.finished.then(() => start.remove(), () => start.remove());
  };

  /** Move the pointer to the message's point; resolves when it got there. */
  const movePointer = ({ x, y, action }: PointerMessage): Promise<void> => {
    const to = { x, y };
    const from = position();
    // A tab nobody can see (background tab, minimized window) doesn't
    // animate, and the input mustn't wait for it.
    const instant = !from || reducedMotion.matches || document.visibilityState !== "visible";
    const plan = planMotion(from ?? to, to, { reducedMotion: instant });
    motion?.cancel();
    tilt.getAnimations().forEach((a) => a.cancel());
    // The resting state is the target: once the animation ends (or is
    // replaced), the pointer stays there.
    pointer.style.transform = at(x, y);
    pointer.classList.add("shown");
    target = to;
    if (action === "drag" && from) trail(from, to, plan.duration);

    const arrive = () => {
      if (action === "click") ripple(to);
    };
    if (plan.duration === 0) {
      motion = null;
      arrive();
      return Promise.resolve();
    }
    const timing = { duration: plan.duration, easing: "linear" };
    const travel = pointer.animate(
      plan.keyframes.map((k) => ({ offset: k.offset, transform: at(k.x, k.y) })),
      timing,
    );
    tilt.animate(
      plan.keyframes.map((k) => ({ offset: k.offset, transform: `rotate(${k.angle}deg)` })),
      timing,
    );
    motion = travel;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", done);
        // Replaced by a newer move: that one draws its own effects.
        if (motion === travel) arrive();
        resolve();
      };
      // Frames stop when the tab is hidden mid-way: don't hold the input up.
      const timer = setTimeout(done, plan.duration + ARRIVAL_SLACK_MS);
      document.addEventListener("visibilitychange", done);
      travel.finished.then(done, done);
    });
  };

  const applyState = (state: OverlayStateMessage) => {
    if (!state.controlled) return remove();
    paused = state.paused;
    takenOver = state.takenOver === true;
    approval = state.approval ?? null;
    userRequest = approval ? null : (state.userRequest ?? null);
    glow.classList.toggle("on", state.active && !state.paused && !takenOver && !userRequest);
    bar.classList.toggle("paused", state.paused);
    bar.classList.toggle("asking", approval !== null);
    const doing = !state.paused && !takenOver && approval === null && userRequest === null ? (state.activity ?? null) : null;
    bar.classList.toggle("busy", doing !== null);
    activity.textContent = doing ?? "";
    bar.classList.toggle("requesting", userRequest !== null);
    bar.classList.toggle("taken", takenOver && !approval && !userRequest);
    const task = state.task ? ` · ${state.task}` : "";
    label.textContent = approval
      ? `Allow Hermes to ${approval.action} on ${approval.origin}?`
      : userRequest
        ? `Hermes asks: ${userRequest.reason}`
        : takenOver
          ? "You have control of this tab · Hermes is waiting"
          : state.paused
            ? `Hermes is paused${task}`
            : `Hermes is controlling this tab${task}${state.allowAllSites ? " · All sites allowed" : ""}`;
    pause.textContent = state.paused ? "Resume" : "Pause";
    pause.title = state.paused ? "Let Hermes carry on" : "Pause Hermes in every tab";
    takeover.textContent = takenOver ? "Resume" : "Take over";
    takeover.title = takenOver ? "Hand this tab back to Hermes" : "Take this tab over: Hermes stops acting in it until you press Resume";
  };

  function onMessage(message: unknown, _sender: unknown, sendResponse: (r?: unknown) => void): boolean | undefined {
    const type = (message as { type?: unknown } | null)?.type;
    if (type === POINTER_MESSAGE_TYPE) {
      void movePointer(message as PointerMessage).then(() => sendResponse({ arrived: true }));
      return true;
    }
    if (type === OVERLAY_STATE_MESSAGE_TYPE) applyState(message as OverlayStateMessage);
    else if (type === OVERLAY_VISIBILITY_MESSAGE_TYPE) {
      const visible = (message as OverlayVisibilityMessage).visible;
      host.style.setProperty("display", visible ? "block" : "none", "important");
      sendResponse({ visible });
    } else if (type === OVERLAY_PASSTHROUGH_MESSAGE_TYPE) {
      passthrough = Math.max(0, passthrough + ((message as OverlayPassthroughMessage).passthrough ? 1 : -1));
      bar.style.setProperty("pointer-events", passthrough > 0 ? "none" : "auto", "important");
      sendResponse({ passthrough: passthrough > 0 });
    }
    return undefined;
  }
  chrome.runtime.onMessage.addListener(onMessage);
}

mount();
