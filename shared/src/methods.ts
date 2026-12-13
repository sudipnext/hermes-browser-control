// Methods the extension answers, with their params and results. The MCP server
// calls these over the socket; the extension implements them.
import type { InputMode } from "./protocol.js";

/** Title of the tab group the agent may act in. Tabs outside it are off limits. */
export const HERMES_GROUP_TITLE = "Hermes";

/** Between the group title and the task label: "Hermes · Filing expense report". */
export const TASK_SEPARATOR = " · ";

/** Longest task label shown in the tab group title and the control bar. */
export const MAX_TASK_LABEL_CHARS = 40;

/** The task label as shown: one line, at most MAX_TASK_LABEL_CHARS, cut at a word with "…". */
export function taskLabel(task: string | undefined): string {
  const flat = (task ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_TASK_LABEL_CHARS) return flat;
  const cut = flat.slice(0, MAX_TASK_LABEL_CHARS - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space >= MAX_TASK_LABEL_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The Hermes group's title for a task: "Hermes", or "Hermes · <label>". */
export function hermesGroupTitle(task?: string): string {
  const label = taskLabel(task);
  return label ? `${HERMES_GROUP_TITLE}${TASK_SEPARATOR}${label}` : HERMES_GROUP_TITLE;
}

/** Whether a tab group title marks a Hermes group ("Hermes" with or without a task label). */
export function isHermesGroupTitle(title: string | undefined): boolean {
  return title === HERMES_GROUP_TITLE || (title?.startsWith(`${HERMES_GROUP_TITLE}${TASK_SEPARATOR}`) ?? false);
}

export const Methods = {
  Ping: "ping",
  TabsList: "tabs.list",
  TabCreate: "tabs.create",
  TabClose: "tabs.close",
  TabSelect: "tabs.select",
  Navigate: "tabs.navigate",
  TabsFinish: "tabs.finish",
  UserRequest: "user.request",
  UserWait: "user.wait",
  Screenshot: "page.screenshot",
  Click: "input.click",
  MouseMove: "input.mouseMove",
  Drag: "input.drag",
  Scroll: "input.scroll",
  Type: "input.type",
  Key: "input.key",
  ReadPage: "page.read",
  Find: "page.find",
  GetText: "page.getText",
  FormInput: "page.formInput",
  Evaluate: "page.evaluate",
  Dialog: "page.dialog",
} as const;

export interface TabInfo {
  id: number;
  url: string;
  title: string;
  active: boolean;
}

export interface TabsListResult {
  tabs: TabInfo[];
}

export interface TabCreateParams {
  url?: string;
  /** Wait at most this long for the page to load (only when url is set). */
  timeoutMs?: number;
  /** tabs.finish leaves this tab open (a deliverable the user should see). */
  keep?: boolean;
  /** Short task label for the tab group title and the control bar; "" clears it. */
  task?: string;
}

export interface TabsFinishParams {
  /** Agent-created tabs to leave open besides those created with keep. */
  keep?: number[];
}

export interface TabsFinishResult {
  /** Agent-created tabs that were closed. */
  closed: number[];
  /** Agent-created tabs left open (keep). */
  kept: TabInfo[];
  /** Tabs in the Hermes group the agent didn't create (the user moved them in): left alone. */
  notOwned: TabInfo[];
}

// --- Asking the user to act in a tab ------------------------------------------------

export const DEFAULT_USER_REQUEST_TIMEOUT_SEC = 300;
export const MAX_USER_REQUEST_TIMEOUT_SEC = 900;
/**
 * One request_user / wait_user call waits at most this long before it
 * returns "waiting": under the 60 s tool-call timeout common MCP clients use,
 * so a long wait is a few calls instead of one that the client abandons.
 */
export const USER_WAIT_SLICE_MS = 45_000;

export type UserRequestStatus = "done" | "cancelled" | "timeout" | "waiting";

export interface UserRequestParams {
  tabId?: number;
  /** Shown in the control bar, e.g. "Please log in, then press Done". */
  reason: string;
  /** How long the request stays up (default 300, at most 900). */
  timeoutSec?: number;
}

export interface UserWaitParams {
  tabId?: number;
}

export interface UserRequestResult {
  tabId: number;
  /**
   * done: the user pressed Done. cancelled: they pressed Cancel, closed the
   * tab or pressed Stop. timeout: nobody answered within timeoutSec. waiting:
   * still up; call wait_user to keep waiting.
   */
  status: UserRequestStatus;
  reason: string;
  /** Seconds left before the request times out (status "waiting"). */
  remainingSec?: number;
  /** The tab after the user's turn (status "done"). */
  tab?: TabInfo;
}

export interface TabIdParams {
  tabId: number;
}

export type NavigateAction = "back" | "forward" | "reload";

export interface NavigateParams {
  /** Defaults to the active tab of the Hermes group. */
  tabId?: number;
  url?: string;
  action?: NavigateAction;
  timeoutMs?: number;
}

export interface NavigateResult {
  tab: TabInfo;
  /** False if the page was still loading when timeoutMs ran out. */
  loaded: boolean;
}

export interface TabCreateResult extends NavigateResult {
  /** True if the "Hermes" group did not exist and was created for this tab. */
  groupCreated: boolean;
}

export interface TabCloseResult {
  closed: number;
}

// --- Screenshots and input (chrome.debugger / CDP) ---------------------------
//
// All x/y coordinates the agent passes are pixels of the last full-viewport
// screenshot of that tab (see coords.ts); the extension maps them to CSS pixels.

export type ImageFormat = "jpeg" | "png";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotParams {
  tabId?: number;
  /** Default "jpeg". */
  format?: ImageFormat;
  /** JPEG quality 1-100 (default 80). */
  quality?: number;
  /**
   * Crop to this rectangle (screenshot coordinates) and render it at up to the
   * device resolution: a zoomed view. Doesn't change the coordinate system
   * clicks use.
   */
  region?: Rect;
}

export interface ScreenshotResult {
  tabId: number;
  /** Base64 image bytes. */
  data: string;
  format: ImageFormat;
  /** Image size in pixels. */
  width: number;
  height: number;
  /** Image pixels per CSS pixel. */
  scale: number;
  /** CSS viewport size the full screenshot covers. */
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  /** For region screenshots: the region in full-screenshot coordinates. */
  region?: Rect;
}

export type MouseButton = "left" | "right" | "middle";

/**
 * A point is either x/y in screenshot pixels or `ref`, an element ref from the
 * tab's latest read_page (scrolled into view, then its centre is used).
 */
export interface PointParams {
  tabId?: number;
  x?: number;
  y?: number;
  ref?: string;
}

export interface ClickParams extends PointParams {
  button?: MouseButton;
  /** 2 for a double click, 3 for a triple click. */
  clickCount?: number;
  /** Held during the click, e.g. "ctrl" or "shift+ctrl". */
  modifiers?: string;
}

export interface DragParams {
  tabId?: number;
  fromX?: number;
  fromY?: number;
  /** Start at this element instead of fromX/fromY. */
  fromRef?: string;
  toX?: number;
  toY?: number;
  /** End at this element instead of toX/toY. */
  toRef?: string;
  /** Intermediate mouse moves (default 10). */
  steps?: number;
}

export interface ScrollParams extends PointParams {
  deltaX?: number;
  deltaY?: number;
}

export interface TypeParams {
  tabId?: number;
  text: string;
  /** Click this element first to focus it. */
  ref?: string;
}

export interface KeyParams {
  tabId?: number;
  /** One or more combos separated by spaces, e.g. "ctrl+a Delete" or "shift+Tab". */
  keys: string;
}

/** Result of pointer actions: where the event landed, in CSS pixels. */
export interface PointerResult {
  tabId: number;
  x: number;
  y: number;
  /** The element ref acted on, when the call used one. */
  ref?: string;
  /**
   * Firefox: "synthetic" (the page saw isTrusted=false events) or "trusted"
   * (WebDriver BiDi). Absent in Chrome (trusted).
   */
  inputMode?: InputMode;
  /** Something worth knowing about the target (Firefox: e.g. a canvas that may ignore synthetic events). */
  note?: string;
}

export interface InputResult {
  tabId: number;
  /**
   * Firefox: "synthetic" (the page saw isTrusted=false events) or "trusted"
   * (WebDriver BiDi). Absent in Chrome (trusted).
   */
  inputMode?: InputMode;
}

// --- Page reading (accessibility tree) ----------------------------------------

export type ReadPageFilter = "interactive" | "all";

export const DEFAULT_READ_MAX_CHARS = 20_000;
export const MAX_READ_MAX_CHARS = 200_000;

export interface ReadPageParams {
  tabId?: number;
  /** "all" (default): the whole tree, compacted. "interactive": controls, landmarks and headings only. */
  filter?: ReadPageFilter;
  /** Truncate the rendered tree at this many characters (default 20000). */
  maxChars?: number;
}

export interface ReadPageResult {
  tabId: number;
  url: string;
  title: string;
  /** The compact tree, one node per line; interactive and landmark nodes carry a ref like [e12]. */
  tree: string;
  /** Number of refs in this snapshot (all of them, even past a truncation). */
  refCount: number;
  truncated: boolean;
  /** Frames whose content isn't in the tree (e.g. cross-origin iframes). */
  framesNotExpanded: number;
}

export interface FindParams {
  tabId?: number;
  /** Case-insensitive text matched against names and values. */
  query?: string;
  /** Exact accessibility role, e.g. "button", "link", "textbox". */
  role?: string;
  /** Default 20. */
  limit?: number;
}

export interface FindMatch {
  /** Ref of the matching node, or of its nearest ancestor with one (see `within`). */
  ref?: string;
  /** Set when the matching node has no ref itself (e.g. text): the nearest ancestor's ref. */
  within?: string;
  /** The node as it appears in read_page output. */
  line: string;
}

export interface FindResult {
  tabId: number;
  matches: FindMatch[];
  /** Total matches before the limit. */
  total: number;
}

export interface GetTextParams {
  tabId?: number;
  /** Default 20000. */
  maxChars?: number;
}

export interface GetTextResult {
  tabId: number;
  url: string;
  title: string;
  /** "main" when a main/article region was used, else "body". */
  source: string;
  text: string;
  truncated: boolean;
}

export interface FormInputParams {
  tabId?: number;
  ref: string;
  /**
   * select: option value or label (array for multi-select); checkbox/radio:
   * true/false; text inputs and textareas: the new value.
   */
  value: string | number | boolean | string[];
}

export interface FormInputResult {
  tabId: number;
  ref: string;
  /** The element's state afterwards: value, checked, or selected options. */
  value?: string | string[];
  checked?: boolean;
  /** "synthetic" in Firefox (form_input always sets values through the DOM). */
  inputMode?: InputMode;
}

// --- JavaScript and dialogs ------------------------------------------------------

export const DEFAULT_JS_TIMEOUT_MS = 5_000;
export const MAX_JS_TIMEOUT_MS = 30_000;

export interface EvaluateParams {
  tabId?: number;
  /** Expression or statements; the last expression's value is returned. Top-level await works. */
  code: string;
  /** Wait for a returned promise (default true). */
  awaitPromise?: boolean;
  /** Default 5000, at most 30000. */
  timeoutMs?: number;
  /** Cut the JSON output at this many characters (default 20000). */
  maxChars?: number;
}

export interface EvaluateResult {
  tabId: number;
  /** typeof the result ("undefined", "object", ...). */
  type: string;
  /** JSON of the value, or its description when it can't be serialised (DOM nodes, functions). */
  output: string;
  truncated: boolean;
}

export type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";

/** A JavaScript dialog open in a Hermes tab. */
export interface DialogInfo {
  tabId: number;
  type: DialogType;
  message: string;
  url: string;
  /** The prompt's default text. */
  defaultPrompt?: string;
  /**
   * Firefox only: dialogs don't block the page there. The page already got
   * this answer (dismissed unless the dialog tool set "accept" beforehand).
   */
  answered?: "accepted" | "dismissed";
}

export interface DialogParams {
  tabId?: number;
  action: "accept" | "dismiss";
  /** Text to enter in a prompt() before accepting. */
  text?: string;
}

export interface DialogResult {
  tabId: number;
  action: "accept" | "dismiss";
  /** The dialog handled. Firefox: absent when none was open and the answer was set for the next one. */
  handled?: DialogInfo;
  /** Firefox: the answer is set for the next dialog in this tab. */
  armed?: boolean;
  note?: string;
}

/**
 * Result of an action that opened a dialog before it finished (the page is
 * blocked until the dialog is handled). The action took effect up to that point.
 */
export interface InterruptedByDialogResult {
  tabId: number;
  dialog: DialogInfo;
  note: string;
}

/** Extension -> MCP server events (Event.event). */
export const Events = {
  /** data: DialogInfo */
  DialogOpened: "dialog.opened",
  /** data: { tabId: number } */
  DialogClosed: "dialog.closed",
  /**
   * The user did something in the browser (focused a window, switched tabs).
   * With two browsers connected, the MCP server defaults to the one that
   * had user activity last. data: { at: number } (ms since the epoch)
   */
  UserActivity: "user.activity",
} as const;

// --- Site approval -----------------------------------------------------------------

/** How long an action waits for the user to answer the site approval prompt. */
export const APPROVAL_TIMEOUT_MS = 60_000;

export type ApprovalDecision = "once" | "always" | "deny";

export interface ApprovalRequest {
  id: string;
  tabId: number;
  /** originKey() of the page. */
  origin: string;
  /** The tool waiting, e.g. "click". */
  action: string;
}

/** Service worker -> overlay: show (request) or clear (null) the approval prompt. */
export const APPROVAL_PROMPT_MESSAGE_TYPE = "hermes:approval-prompt";

export interface ApprovalPromptMessage {
  type: typeof APPROVAL_PROMPT_MESSAGE_TYPE;
  request: ApprovalRequest | null;
}

/** Overlay or popup -> service worker: the user's answer. */
export const APPROVAL_DECISION_MESSAGE_TYPE = "hermes:approval-decision";

export interface ApprovalDecisionMessage {
  type: typeof APPROVAL_DECISION_MESSAGE_TYPE;
  id: string;
  decision: ApprovalDecision;
}

/** chrome.storage keys. */
export const StorageKeys = {
  /** local: Record<origin, "always"> */
  ApprovedSites: "approvedSites",
  /** session: Record<origin, "once" | "deny"> (cleared on Stop and when the browser closes) */
  SessionDecisions: "sessionSiteDecisions",
  /** local: string[] of blocklist rules; absent means DEFAULT_BLOCKLIST */
  Blocklist: "blocklist",
  /**
   * local: boolean, absent means false. "Allow all sites": skip site approval
   * on every origin (the blocklist and the sensitive-field guard still
   * apply). Only the toolbar popup writes it; the agent can only read it
   * through ping/status.
   */
  AllowAllSites: "allowAllSites",
} as const;

export const MAX_WAIT_MS = 10_000;

/** Message the extension sends to the tab's content side on each pointer action. */
export const POINTER_MESSAGE_TYPE = "hermes:pointer";

export type PointerAction = "move" | "click" | "drag" | "scroll";

export interface PointerMessage {
  type: typeof POINTER_MESSAGE_TYPE;
  /** CSS pixels in the viewport. */
  x: number;
  y: number;
  action: PointerAction;
}

/** Attribute on the overlay's host element (a child of <html>). */
export const OVERLAY_HOST_ATTRIBUTE = "data-hermes-overlay";

/** Service worker -> overlay: show or hide the whole overlay (hidden while a screenshot is taken). */
export const OVERLAY_VISIBILITY_MESSAGE_TYPE = "hermes:overlay-visibility";

export interface OverlayVisibilityMessage {
  type: typeof OVERLAY_VISIBILITY_MESSAGE_TYPE;
  visible: boolean;
}

/**
 * Service worker -> overlay: let the agent's mouse events through the control
 * bar (on while the agent's input is dispatched, so a click meant for the page
 * under the bar reaches the page). Counted: every true needs a false.
 */
export const OVERLAY_PASSTHROUGH_MESSAGE_TYPE = "hermes:overlay-passthrough";

export interface OverlayPassthroughMessage {
  type: typeof OVERLAY_PASSTHROUGH_MESSAGE_TYPE;
  passthrough: boolean;
}

/** Service worker -> overlay: the agent's state, for the control bar and the glow. */
export const OVERLAY_STATE_MESSAGE_TYPE = "hermes:overlay-state";

export interface OverlayStateMessage {
  type: typeof OVERLAY_STATE_MESSAGE_TYPE;
  /** False removes the overlay (the tab is no longer controlled). */
  controlled: boolean;
  /** A request is running or ran moments ago: show the viewport glow. */
  active: boolean;
  paused: boolean;
  /** A site approval prompt to show in this tab's control bar. */
  approval: ApprovalRequest | null;
  /** "Allow all sites" is on: the bar says so. */
  allowAllSites: boolean;
  /** The task label (taskLabel()), shown after the bar's text; "" for none. */
  task?: string;
  /** The user took this tab over: the bar offers Resume. */
  takenOver?: boolean;
  /** The agent asked the user to do something here: the bar shows it with Done and Cancel. */
  userRequest?: { id: string; reason: string } | null;
}

/** Overlay or popup -> service worker. */
export const CONTROL_MESSAGE_TYPE = "hermes:control";

/**
 * takeover / handback: the user takes the sending tab over from the agent, or
 * hands it back (Resume). Overlay only (the tab is the sender's).
 */
export type ControlAction = "status" | "stop" | "pause" | "resume" | "takeover" | "handback";

export interface ControlMessage {
  type: typeof CONTROL_MESSAGE_TYPE;
  action: ControlAction;
}

/** Overlay -> service worker: the user pressed Done or Cancel on a request_user prompt. */
export const USER_REQUEST_ANSWER_MESSAGE_TYPE = "hermes:user-request-answer";

export interface UserRequestAnswerMessage {
  type: typeof USER_REQUEST_ANSWER_MESSAGE_TYPE;
  id: string;
  answer: "done" | "cancelled";
}

/**
 * Overlay -> service worker: the user pressed a key or a pointer button in the
 * page (trusted events only, not on the control bar). `at` is Date.now().
 */
export const USER_INPUT_MESSAGE_TYPE = "hermes:user-input";

export interface UserInputMessage {
  type: typeof USER_INPUT_MESSAGE_TYPE;
  kind: "pointer" | "key";
  at: number;
}

export interface ControlledTab {
  id: number;
  title: string;
  url: string;
  /** The debugger is attached (the agent has acted on it). */
  attached: boolean;
}

/** Reply to every control message. */
export interface ControlStatus {
  connected: boolean;
  paused: boolean;
  /** Requests currently running or waiting on a pause. */
  pending: number;
  tabs: ControlledTab[];
  /** Site approval prompts waiting for the user. */
  approvals: ApprovalRequest[];
  /** How input reaches pages (Firefox: synthetic, or trusted over WebDriver BiDi). */
  inputMode?: InputMode;
  /** Why input is synthetic, or where trusted input comes from. */
  inputNote?: string;
}

export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
export const MAX_NAVIGATION_TIMEOUT_MS = 120_000;
