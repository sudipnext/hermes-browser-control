// Methods the extension answers, with their params and results. The MCP server
// calls these over the socket; the extension implements them.
import type { BrowserName, InputMode } from "./protocol.js";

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
  WaitFor: "page.waitFor",
  Batch: "batch.run",
  ReadConsole: "devtools.console",
  ReadNetwork: "devtools.network",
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

export interface TabCreateParams extends SettleParams {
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

export interface NavigateParams extends SettleParams {
  /** Defaults to the active tab of the Hermes group. */
  tabId?: number;
  url?: string;
  action?: NavigateAction;
  timeoutMs?: number;
}

export interface NavigateResult extends SettledResult {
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
  /**
   * Draw numbered boxes over the interactive elements in view onto the image
   * (never into the page) and list them with their refs in `labels`.
   */
  labels?: boolean;
}

/** One numbered box of a labeled screenshot. */
export interface ScreenshotLabel {
  /** The number drawn on the image. */
  label: number;
  /** Element ref, usable with click, type and the other ref tools. */
  ref: string;
  role: string;
  name: string;
  /** Text of the surrounding card/row/form, to tell duplicates apart. */
  container?: string;
  /** The element's box on the image, in image pixels (clipped to the image). */
  box: Rect;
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
  /** labels: true only: the numbered elements, in label order. */
  labels?: ScreenshotLabel[];
  /** labels: true only: interactive elements in view left unlabeled (over the cap or too small). */
  labelsOmitted?: number;
  /** Chrome wasn't drawing the tab, so Hermes brought its window to the front first. */
  focusedWindow?: boolean;
}

export type MouseButton = "left" | "right" | "middle";

// --- Settling after actions ------------------------------------------------------

/**
 * Why an action stopped waiting for the page: the DOM went quiet with no
 * requests in flight, the wait hit its cap, a navigation it started finished
 * loading (or hit the longer navigation cap), or a JavaScript dialog opened.
 */
export type SettleReason = "quiet" | "cap" | "navigation" | "dialog";

/** How long an action waited for the page to settle afterwards, and why it stopped. */
export interface Settled {
  waitedMs: number;
  reason: SettleReason;
}

/**
 * Action params: settle false returns right after the input, without waiting
 * for the page. report: how much of the action's effects to return.
 */
export interface SettleParams {
  settle?: boolean;
  report?: EffectsReport;
}

/** Action results carry how the page settled (absent with settle: false) and what the action did. */
export interface SettledResult {
  settled?: Settled;
  effects?: Effects;
}

// --- Effects of an action -------------------------------------------------------

/**
 * How much an action reports about what it changed: "brief" (default; page
 * changes capped at EFFECTS_BRIEF_LINES), "full" (up to EFFECTS_FULL_LINES,
 * plus the focused element even if it didn't move), "none" (nothing, no cost).
 */
export type EffectsReport = "brief" | "full" | "none";

export const EFFECTS_BRIEF_LINES = 15;
export const EFFECTS_FULL_LINES = 200;

/** An element named in an effects report. Name and value are page content. */
export interface EffectElement {
  /** Its ref, the one read_page and find show (when it could be resolved). */
  ref?: string;
  role: string;
  /** Accessible name; for alerts and status messages, their text. */
  name: string;
  value?: string;
  /** e.g. "checked", "expanded", "disabled". */
  states?: string[];
}

/** An element whose name, value or state changed: changes like "unchecked -> checked". */
export interface EffectChange extends EffectElement {
  changes: string[];
}

/** A tab the action opened. */
export interface EffectTab {
  tabId: number;
  url: string;
  /** In the Hermes group, so the tools can use it. */
  inHermesGroup: boolean;
}

/**
 * What an action did, measured around it: navigation, tabs, dialogs, the
 * element acted on, focus, and a diff of the interactive elements, landmarks,
 * headings and live regions in the viewport before and after.
 */
export interface Effects {
  /** The tab's URL changed (newDocument: a new page loaded, else same-page history). */
  navigated?: { from: string; to: string; title?: string; newDocument: boolean };
  tabsOpened?: EffectTab[];
  /** The action closed its own tab. */
  tabClosed?: boolean;
  /** A JavaScript dialog opened. Its message is page content. */
  dialog?: { type: DialogType; message: string; answered?: "accepted" | "dismissed" };
  /** The element acted on and its state afterwards; gone: no longer visible on the page. */
  target?: EffectChange & { gone?: boolean };
  /** The focused element afterwards (brief: only when focus moved elsewhere than the target). */
  focus?: EffectElement;
  /** The window scrolled (CSS px). */
  scrolled?: { fromX: number; fromY: number; toX: number; toY: number };
  /** Alerts and status messages that appeared or changed text (name = their text). */
  announced?: EffectElement[];
  added?: EffectElement[];
  changed?: EffectChange[];
  removed?: EffectElement[];
  /** After a scroll: what came into the viewport. Not listed after a navigation. */
  inView?: EffectElement[];
  /**
   * After a navigation: the first heading in view on the new page. The page's
   * elements aren't listed (added, changed, removed, inView stay empty):
   * find or read_page shows them.
   */
  pageHeading?: EffectElement;
  /** Page-change lines left out by the cap. */
  more?: number;
  /** Nothing visible changed: no navigation, tab, dialog, state change or element added or removed. */
  noChange?: boolean;
  /** Why some of it couldn't be measured. */
  note?: string;
}

/**
 * An element described by what it shows instead of by ref: its visible text,
 * role, accessible name, label, placeholder or a CSS selector, optionally
 * narrowed to a container. Every given field must match. Text fields match
 * exactly first, then ignoring case, then as a substring (unless exact).
 */
export interface TargetSpec {
  /** Visible text: a button's or link's text, or a run of text on the page. */
  text?: string;
  /** Accessibility role, e.g. "button", "link", "textbox", "checkbox". */
  role?: string;
  /** Accessible name (what read_page shows in quotes). */
  name?: string;
  /** A form field's label. */
  label?: string;
  /** A text field's placeholder. */
  placeholder?: string;
  /** CSS selector, matched in the top document. */
  selector?: string;
  /** Only inside this element: a ref, or text of the surrounding card, row, form, dialog or landmark. */
  within?: string;
  /** Pick this match (0-based, document order) when several match. */
  nth?: number;
  /** Whole-text matches only (case-insensitive), no substrings. */
  exact?: boolean;
}

/**
 * A point is either x/y in screenshot pixels, `ref`, an element ref from the
 * tab's latest read_page or find, or `target`, an element described by text,
 * role, label... (scrolled into view, checked to be visible, enabled, still
 * and not covered, then its centre is used).
 */
export interface PointParams extends SettleParams {
  tabId?: number;
  x?: number;
  y?: number;
  ref?: string;
  target?: TargetSpec;
}

export interface ClickParams extends PointParams {
  button?: MouseButton;
  /** 2 for a double click, 3 for a triple click. */
  clickCount?: number;
  /** Held during the click, e.g. "ctrl" or "shift+ctrl". */
  modifiers?: string;
}

export interface DragParams extends SettleParams {
  tabId?: number;
  fromX?: number;
  fromY?: number;
  /** Start at this element instead of fromX/fromY. */
  fromRef?: string;
  fromTarget?: TargetSpec;
  toX?: number;
  toY?: number;
  /** End at this element instead of toX/toY. */
  toRef?: string;
  toTarget?: TargetSpec;
  /** Intermediate mouse moves (default 10). */
  steps?: number;
}

/** Without deltaX/deltaY, a ref or target is scrolled into view (centred). */
export interface ScrollParams extends PointParams {
  deltaX?: number;
  deltaY?: number;
}

export interface TypeParams extends SettleParams {
  tabId?: number;
  text: string;
  /** Click this element first to focus it. */
  ref?: string;
  /** Or describe the element to click first. */
  target?: TargetSpec;
}

/** The element an action resolved to (ref or target). */
export interface ActedOn {
  /** The element ref acted on, when the call used a ref or a target. */
  ref?: string;
  /** Role and accessible name of that element (for text, the text itself). */
  role?: string;
  name?: string;
}

export interface KeyParams extends SettleParams {
  tabId?: number;
  /** One or more combos separated by spaces, e.g. "ctrl+a Delete" or "shift+Tab". */
  keys: string;
}

/** Result of pointer actions: where the event landed, in CSS pixels. */
export interface PointerResult extends ActedOn, SettledResult {
  tabId: number;
  x: number;
  y: number;
  /**
   * Firefox: "synthetic" (the page saw isTrusted=false events) or "trusted"
   * (WebDriver BiDi). Absent in Chrome (trusted).
   */
  inputMode?: InputMode;
  /**
   * Something worth knowing about the action (Firefox: e.g. a canvas that may
   * ignore synthetic events; Chrome: the tab isn't being drawn, so input is slow).
   */
  note?: string;
  /**
   * Set when the ref's element had been replaced (the page re-rendered it) and
   * the ref was matched to its replacement before acting: says which element.
   */
  reResolved?: string;
  /** scroll with a ref or target and no delta: the element was scrolled into view. */
  scrolledIntoView?: boolean;
  /** drag: the element it started on, when fromRef or fromTarget was used. */
  from?: ActedOn;
  /** Chrome wasn't drawing the tab, so Hermes made it active and brought its window to the front first. */
  focusedWindow?: boolean;
}

export interface InputResult extends ActedOn, SettledResult {
  tabId: number;
  /** type with a ref or target: the CSS-pixel point clicked to focus the field. */
  x?: number;
  y?: number;
  /**
   * Firefox: "synthetic" (the page saw isTrusted=false events) or "trusted"
   * (WebDriver BiDi). Absent in Chrome (trusted).
   */
  inputMode?: InputMode;
  /** As in PointerResult: the ref was re-resolved to a replacement element. */
  reResolved?: string;
  /** Chrome: the tab isn't being drawn, so input is slow. */
  note?: string;
  /** Chrome wasn't drawing the tab, so Hermes made it active and brought its window to the front first. */
  focusedWindow?: boolean;
}

// --- Page reading (accessibility tree) ----------------------------------------

export type ReadPageFilter = "interactive" | "all";

export const DEFAULT_READ_MAX_CHARS = 20_000;
export const MAX_READ_MAX_CHARS = 200_000;
/** Nodes a read_page or find snapshot holds at most; past it the tree is cut. */
export const MAX_READ_ELEMENTS = 20_000;

export interface ReadPageParams {
  tabId?: number;
  /** "all" (default): the whole tree, compacted. "interactive": controls, landmarks and headings only. */
  filter?: ReadPageFilter;
  /** Truncate the rendered tree at this many characters (default 20000). */
  maxChars?: number;
  /** Only the subtree of this ref (e.g. a landmark, form or dialog). */
  ref?: string;
  /** Leave out controls outside the viewport. */
  viewportOnly?: boolean;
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
  /** Characters of tree returned, and the cap (max_chars) it was cut at. */
  chars: number;
  maxChars: number;
  /** Nodes in the snapshot, and the cap; elementsCapped means the page had more. */
  elements: number;
  maxElements: number;
  elementsCapped: boolean;
}

export interface FindParams {
  tabId?: number;
  /** Words to look for in names, values, labels, placeholders and nearby text (ranked). */
  query?: string;
  /** Exact accessibility role, e.g. "button", "link", "textbox". */
  role?: string;
  /** Default 20. */
  limit?: number;
}

export interface FindMatch {
  /** Ref of the matching node; absent for text (see `within`). */
  ref?: string;
  /** Set when the matching node has no ref itself (e.g. text): the nearest ancestor's ref. */
  within?: string;
  role: string;
  name: string;
  /** Controls only: false when the element is outside the viewport (refs scroll it into view). */
  inViewport?: boolean;
  /** Text of the surrounding card, row, list item, dialog or form, to tell duplicates apart. */
  container?: string;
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

export interface FormInputParams extends SettleParams {
  tabId?: number;
  /** The control: a ref, or a target (one of the two). */
  ref?: string;
  target?: TargetSpec;
  /**
   * select: option value or label (array for multi-select); checkbox/radio:
   * true/false; text inputs, textareas and contenteditable elements: the new value.
   */
  value: string | number | boolean | string[];
}

export interface FormInputResult extends SettledResult {
  tabId: number;
  ref: string;
  role?: string;
  name?: string;
  /** The element's state afterwards: value, checked, or selected options. */
  value?: string | string[];
  checked?: boolean;
  /** "synthetic" in Firefox (form_input always sets values through the DOM). */
  inputMode?: InputMode;
  /** As in PointerResult: the ref was re-resolved to a replacement element. */
  reResolved?: string;
}

// --- JavaScript and dialogs ------------------------------------------------------

export const DEFAULT_JS_TIMEOUT_MS = 5_000;
export const MAX_JS_TIMEOUT_MS = 30_000;

export type JsMode = "read" | "write";
export const JS_MODES: readonly JsMode[] = ["read", "write"];

export interface EvaluateParams {
  tabId?: number;
  /** Expression or statements; the last expression's value is returned. Top-level await works. */
  code: string;
  /**
   * "read" (default): changes to the page (clicks, focus, DOM and attribute
   * writes, navigation, non-GET requests) are refused with js_read_only.
   * "write": anything goes, as in the page's console.
   */
  mode?: JsMode;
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
  /** The mode the code ran in. */
  mode: JsMode;
  /** Write mode: the code clicked, typed or navigated; names the tools for that. */
  hint?: string;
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
  effects?: Effects;
}

// --- batch ----------------------------------------------------------------------

/** Most steps one batch may hold. */
export const BATCH_MAX_STEPS = 20;

/** Methods a batch step may call. */
export const BATCH_METHODS: readonly string[] = [
  Methods.Click,
  Methods.Type,
  Methods.Key,
  Methods.MouseMove,
  Methods.Scroll,
  Methods.FormInput,
  Methods.Navigate,
  Methods.WaitFor,
  Methods.TabSelect,
];

export interface BatchStep {
  /** The MCP tool name, for messages ("step 2 (click): ..."). */
  tool: string;
  method: string;
  params: Record<string, unknown>;
}

export interface BatchParams {
  /** Steps without their own tabId act here (default: the active Hermes tab), or on the tab a tab_select step chose. */
  tabId?: number;
  steps: BatchStep[];
  /** Default true: stop when a step that isn't navigate changes the tab's URL. */
  stopOnNavigation?: boolean;
  /** One effects report for the whole batch. */
  report?: EffectsReport;
}

export type BatchStopReason = "error" | "dialog" | "navigation";

export interface BatchStepOutcome {
  /** 1-based. */
  step: number;
  tool: string;
  status: "ok" | "error" | "skipped";
  tabId?: number;
  result?: unknown;
  /** The step opened a JavaScript dialog (the batch stops there). */
  dialog?: DialogInfo;
  error?: { code: string; message: string; next?: string; effect?: "none" | "partial" | "unknown" };
}

export interface BatchResult {
  /** The tab the batch started on (its effects are reported). */
  tabId: number;
  /** Steps that ran, including one that failed. */
  ran: number;
  total: number;
  stopped?: { step: number; reason: BatchStopReason; from?: string; to?: string; dialog?: DialogInfo };
  steps: BatchStepOutcome[];
  effects?: Effects;
}

// --- Console and network capture (read_console, read_network) ------------------
//
// Chrome only (CDP). Capture starts when Hermes first attaches to a tab and
// is kept in per-tab ring buffers, cleared when the tab goes to another origin.

export type ConsoleLevel = "error" | "warning" | "info" | "log" | "debug";
export const CONSOLE_LEVELS: readonly ConsoleLevel[] = ["error", "warning", "info", "log", "debug"];

export const CONSOLE_BUFFER_SIZE = 1_000;
export const NETWORK_BUFFER_SIZE = 500;
export const DEFAULT_LOG_LIMIT = 50;
/** A console message's text is cut at this many characters. */
export const CONSOLE_TEXT_MAX_CHARS = 1_000;
/** A text body (bodyFor) is cut at this many characters. */
export const NETWORK_BODY_MAX_CHARS = 20_000;

export interface ReadConsoleParams {
  tabId?: number;
  /** Case-insensitive regular expression matched against the text and source. */
  pattern?: string;
  /** Minimum level: error > warning > info = log > debug. */
  level?: ConsoleLevel;
  /** The newest this many matches (default 50). */
  limit?: number;
  /** Empty the buffer after reading, so the next call shows only new messages. */
  clear?: boolean;
}

export interface ConsoleEntry {
  /** ms since the epoch. */
  at: number;
  level: ConsoleLevel;
  /** console.* call, uncaught exception, or a message from the browser (failed loads, violations). */
  kind: "console" | "exception" | "browser";
  text: string;
  /** url:line where it was logged or thrown, when known. */
  source?: string;
}

/** What the buffers hold and since when; shared by both results. */
export interface CaptureInfo {
  tabId: number;
  url: string;
  /** Matches before the limit. */
  matched: number;
  /** Entries in the buffer. */
  buffered: number;
  /** Entries pushed out of the full buffer since capture started or the last clear. */
  dropped: number;
  /** When capture started for this page (ms since the epoch). */
  captureStartedAt: number;
  /** Set when the capture misses part of the page's life (it started after the page loaded). */
  captureNote?: string;
  /** The buffer was emptied after this read. */
  cleared?: boolean;
}

export interface ReadConsoleResult extends CaptureInfo {
  /** Oldest first. */
  entries: ConsoleEntry[];
}

export interface ReadNetworkParams {
  tabId?: number;
  /** Case-insensitive regular expression matched against the URL. */
  urlPattern?: string;
  /** HTTP method, e.g. "POST". */
  method?: string;
  /** "404", "4xx", "error" (4xx, 5xx or failed) or "failed" (no response). */
  status?: string;
  /** CDP resource type, e.g. "fetch", "xhr", "document", "script". */
  resourceType?: string;
  limit?: number;
  clear?: boolean;
  /** A requestId from an earlier result: return that request with headers and bodies. */
  bodyFor?: string;
}

export interface NetworkEntry {
  requestId: string;
  /** Start, ms since the epoch. */
  at: number;
  method: string;
  /** With obvious secrets in the query (tokens, keys) redacted. */
  url: string;
  state: "pending" | "done" | "failed";
  status?: number;
  statusText?: string;
  type?: string;
  mimeType?: string;
  durationMs?: number;
  /** Bytes received over the network (0 for cache hits). */
  size?: number;
  /** Why it failed (net::ERR_..., blocked, canceled). */
  error?: string;
  /** It was redirected to the next entry with the same requestId. */
  redirectedTo?: string;
}

export interface NetworkDetail extends NetworkEntry {
  /** Authorization, Cookie and similar headers redacted. */
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** The request body (POST data), with obvious secrets redacted, cut at NETWORK_BODY_MAX_CHARS. */
  requestBody?: string;
  /** Text response body, cut at NETWORK_BODY_MAX_CHARS. */
  responseBody?: string;
  /** Why responseBody is missing or cut (binary, not finished, evicted). */
  bodyNote?: string;
}

export interface ReadNetworkResult extends CaptureInfo {
  /** Oldest first. */
  entries: NetworkEntry[];
  /** Set with bodyFor (entries is then empty). */
  detail?: NetworkDetail;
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

/**
 * The overlay answers a PointerMessage once the pointer has arrived (at once
 * when the tab isn't visible or motion is reduced).
 */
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
  /** What the agent is doing ("Clicking"), or null when idle. */
  activity?: string | null;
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
  /** Which browser this extension runs in. */
  browser?: BrowserName;
  /** The native host this extension is connected to, when connected. */
  hostName?: string;
}

export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
export const MAX_NAVIGATION_TIMEOUT_MS = 120_000;
