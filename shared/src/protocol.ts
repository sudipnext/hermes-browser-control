// Message protocol shared by the extension, the native host and the MCP server.
//
// The same three shapes travel over both hops:
//   socket client (mcp-server) ⇄ native-host  — newline-delimited JSON
//   native-host ⇄ extension                    — Chrome native messaging frames

/** Name Chrome uses to find the native host manifest. */
export const NATIVE_HOST_NAME = "com.sudipnext.hermes_browser_control";

/**
 * The host name before the rename to Hermes Browser Control (0.2.x and
 * older). The extension falls back to it when the new host isn't installed.
 */
export const LEGACY_NATIVE_HOST_NAME = "com.sudipnext.hermes_chrome_control";

/** Prefix of the environment variables that configure the host and server. */
export const ENV_PREFIX = "HERMES_BROWSER_CONTROL_";
/** The prefix before the rename; still read when the new variable is unset. */
export const LEGACY_ENV_PREFIX = "HERMES_CHROME_CONTROL_";

/**
 * HERMES_BROWSER_CONTROL_<suffix>, else the older
 * HERMES_CHROME_CONTROL_<suffix>; undefined when neither is set (or empty).
 */
export function envSetting(env: Record<string, string | undefined>, suffix: string): string | undefined {
  return env[ENV_PREFIX + suffix] || env[LEGACY_ENV_PREFIX + suffix] || undefined;
}

/**
 * The extension's ID, fixed by the `key` in extension/manifest.json. Host
 * manifests allow only this ID. install.sh carries the same value.
 */
export const EXTENSION_ID = "dempbkmlkdjninmhjbdmbjpclfegjkaf";

/**
 * The Firefox add-on ID (browser_specific_settings.gecko.id in the Firefox
 * manifest). Firefox host manifests allow it in allowed_extensions.
 */
export const GECKO_ID = "hermes-chrome-control@sudipnext.github.io";

/** The browsers the extension runs in. Each has its own native host socket. */
export type BrowserName = "chrome" | "firefox";
export const BROWSERS: readonly BrowserName[] = ["chrome", "firefox"];

/** Display names, for messages. */
export const BROWSER_LABELS: Record<BrowserName, string> = { chrome: "Chrome", firefox: "Firefox" };

/**
 * How the extension delivers input: "trusted" (Chrome, CDP: the page sees
 * isTrusted events) or "synthetic" (Firefox without WebDriver BiDi: DOM
 * events dispatched from a content script).
 */
export type InputMode = "trusted" | "synthetic";

/**
 * The socket file name under $XDG_RUNTIME_DIR before there was one socket
 * per browser (0.1.3 and older). The Chrome host still answers on it, as an
 * alias of the Chrome socket.
 */
export const SOCKET_FILE_NAME = "hermes-chrome-control.sock";

/** Socket file name under $XDG_RUNTIME_DIR for one browser's native host. */
export function socketFileName(browser: BrowserName): string {
  return `hermes-browser-control-${browser}.sock`;
}

/**
 * One browser's socket file name before the rename (0.2.x). The host also
 * answers on it, so an MCP server from before the rename still finds it, and
 * the MCP server falls back to it to reach a host from before the rename.
 */
export function legacySocketFileName(browser: BrowserName): string {
  return `hermes-chrome-control-${browser}.sock`;
}

export type RequestId = string | number;

export interface Request<P = unknown> {
  id: RequestId;
  method: string;
  params?: P;
}

export interface ProtocolError {
  /** Stable machine-readable code, e.g. "method_not_found". */
  code: string;
  /** What went wrong, one plain sentence (see docs/errors.md). */
  message: string;
  data?: unknown;
  /** What the agent should do next, when it differs from ERROR_GUIDE[code].next. */
  next?: string;
  /** What happened in the browser, when it differs from ERROR_GUIDE[code].effect. */
  effect?: ErrorEffect;
}

export interface SuccessResponse<R = unknown> {
  id: RequestId;
  result: R;
}

export interface ErrorResponse {
  id: RequestId;
  error: ProtocolError;
}

export type Response<R = unknown> = SuccessResponse<R> | ErrorResponse;

export interface Event<D = unknown> {
  event: string;
  data?: D;
}

export type Message = Request | Response | Event;

/** Error codes used across the pipeline. */
export const ErrorCodes = {
  MethodNotFound: "method_not_found",
  InvalidRequest: "invalid_request",
  Internal: "internal_error",
  ExtensionDisconnected: "extension_disconnected",
  MessageTooLarge: "message_too_large",
  InvalidParams: "invalid_params",
  TabNotFound: "tab_not_found",
  /** The tab exists but is outside the "Hermes" tab group. */
  TabNotAllowed: "tab_not_allowed",
  /** The user dismissed Chrome's "started debugging this browser" banner. */
  DebuggerCanceled: "debugger_canceled",
  /** chrome.debugger could not attach (DevTools open, another debugger, chrome:// page). */
  DebuggerUnavailable: "debugger_unavailable",
  /** An element ref from read_page that no longer matches the page (navigation, element removed). */
  StaleRef: "stale_ref",
  /** A target ({ text, role, label... }) matches no visible element. */
  TargetNotFound: "target_not_found",
  /** A target matches several elements and no nth picks one; nothing was done. */
  AmbiguousTarget: "ambiguous_target",
  /** Another element sits on top of the target at the point Hermes would click. */
  TargetCovered: "target_covered",
  /** The target is disabled, invisible or keeps moving. */
  TargetNotActionable: "target_not_actionable",
  /** The user pressed Stop (control bar or toolbar popup). */
  StoppedByUser: "stopped_by_user",
  /**
   * The user took this tab over (Take over in the control bar, Cancel on
   * Chrome's debugging banner, or their own clicks/keys while the agent
   * worked). Calls on it fail until they press Resume.
   */
  UserTookOver: "user_took_over",
  /** The user paused Hermes and didn't resume before the request gave up waiting. */
  PausedByUser: "paused_by_user",
  /** The page's site is on the user's blocklist. */
  SiteBlocked: "site_blocked",
  /** The user pressed Deny on the site approval prompt. */
  SiteDenied: "site_denied",
  /** Nobody answered the site approval prompt in time. */
  ApprovalTimeout: "approval_timeout",
  /** type/form_input into a password, card or one-time-code field. */
  SensitiveField: "sensitive_field",
  /** A JavaScript alert/confirm/prompt is open in the tab. */
  DialogOpen: "dialog_open",
  /** The js tool's code threw or ran out of time. */
  ScriptError: "script_error",
  /** The js tool's code tried to change the page in read mode (the default); it was stopped. */
  JsReadOnly: "js_read_only",
  /** The page doesn't answer (a script loops, or a navigation never commits even after stopping it). */
  PageUnresponsive: "page_unresponsive",
  /** A screenshot of a tab that isn't showing (background tab, minimized or covered window). */
  TabHidden: "tab_hidden",
  /** A screenshot of a tab whose window is minimized: Chrome draws nothing there. */
  WindowMinimized: "window_minimized",
  /**
   * A screenshot of a tab Chrome isn't drawing (window covered), even after
   * Hermes tried to bring its window to the front.
   */
  NotDrawing: "not_drawing",
  /** The MCP server gave up waiting for a response. */
  Timeout: "timeout",
  /** The tool exists, but the Firefox extension can't do it yet. */
  NotYetSupportedInFirefox: "not_yet_supported_in_firefox",
  /** The request named a browser that isn't connected, or none is. */
  BrowserNotConnected: "browser_not_connected",
  /**
   * Synthetic input (Firefox without WebDriver BiDi) can't do this: file
   * choosers, apps that ignore untrusted events. Use Chrome or trusted mode.
   */
  UntrustedInputRejected: "untrusted_input_rejected",
  /** Host only: WebDriver BiDi isn't usable and nothing was sent; the extension falls back to synthetic input. */
  BidiUnavailable: "bidi_unavailable",
  /** Host only: a WebDriver BiDi action failed after it was sent; it may have run, so it isn't retried. */
  BidiFailed: "bidi_failed",
  /** Another MCP client already holds this browser's native host socket. */
  Busy: "busy",
  /** wait_for's conditions didn't all hold within timeoutMs. */
  WaitTimeout: "wait_timeout",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * What a failed call did in the browser:
 *  - "none": nothing happened (the request was refused or never sent);
 *  - "unknown": it may or may not have taken effect (lost connection, timeout);
 *  - "partial": it started and may have done part of the work.
 */
export type ErrorEffect = "none" | "unknown" | "partial";

/** Per-error overrides a thrower can attach (see MethodError). */
export interface ErrorHint {
  next?: string;
  effect?: ErrorEffect;
}

/**
 * The default next step and browser effect for every error code. The MCP
 * server turns an error into: what went wrong (the message), what happened in
 * the browser (effect, phrased per tool), what to do next, then [code]. A
 * thrower overrides next/effect only when it knows better (docs/errors.md).
 */
export const ERROR_GUIDE: Record<ErrorCode, { next: string; effect: ErrorEffect }> = {
  method_not_found: {
    next: "Update the Hermes extension and MCP server to the same version (status shows both); use another tool meanwhile.",
    effect: "none",
  },
  invalid_request: { next: "Check the tool arguments and try again.", effect: "none" },
  internal_error: {
    next: "Check the page with get_text or read_page before retrying; if it fails again, stop and tell the user.",
    effect: "unknown",
  },
  extension_disconnected: {
    next: "Call status; if the browser is closed or the extension is off, ask the user to open it, then retry.",
    effect: "unknown",
  },
  message_too_large: { next: "Send less: shorter text or code, or a smaller max_chars.", effect: "none" },
  invalid_params: { next: "Fix the arguments as described and try again.", effect: "none" },
  tab_not_found: { next: "Call tabs_list for the current tab ids, or open a tab with tab_create.", effect: "none" },
  tab_not_allowed: {
    next: "Use a tab id from tabs_list, or open one with tab_create; tabs outside the Hermes group are off limits.",
    effect: "none",
  },
  debugger_canceled: { next: "Ask the user whether Hermes may continue in this tab before calling again.", effect: "none" },
  debugger_unavailable: {
    next: "Ask the user to close DevTools or other debuggers on this tab; browser pages such as chrome:// can't be controlled.",
    effect: "none",
  },
  stale_ref: { next: "Call find or read_page for fresh refs, then retry with the new ref.", effect: "none" },
  target_not_found: {
    next: "Call find or read_page and act by ref, or loosen the target (drop exact, role or within).",
    effect: "none",
  },
  ambiguous_target: {
    next: "Act on one of the listed refs, or add within (container text or ref) or nth to the target.",
    effect: "none",
  },
  target_covered: {
    next: "Close or dismiss what covers it (a dialog, banner or menu), or scroll, then retry; take a screenshot if unsure.",
    effect: "none",
  },
  target_not_actionable: {
    next: "Check its state with find (it may still be loading or animating), do what enables it, then retry.",
    effect: "none",
  },
  stopped_by_user: { next: "Don't retry on your own; ask the user how to continue.", effect: "none" },
  user_took_over: {
    next:
      "Stop acting in this tab and ask the user what they did and how to continue; calls on it work again once " +
      "they press Resume in the Hermes control bar.",
    effect: "none",
  },
  paused_by_user: { next: "Wait for the user to press Resume (ask them if needed), then retry.", effect: "none" },
  site_blocked: { next: "Don't retry or work around it; ask the user to do this part themselves.", effect: "none" },
  site_denied: {
    next: "Don't retry; ask the user (they can change it in the Hermes toolbar popup).",
    effect: "none",
  },
  approval_timeout: {
    next: "Ask the user to allow the site in the Hermes control bar or toolbar popup, then retry.",
    effect: "none",
  },
  sensitive_field: {
    next: "Ask the user to fill this field themselves; never type passwords, card numbers or one-time codes.",
    effect: "none",
  },
  dialog_open: { next: "Accept or dismiss it with the dialog tool, then retry.", effect: "none" },
  script_error: {
    next: "Fix the script, or use read_page, find and the action tools instead of js.",
    effect: "partial",
  },
  js_read_only: {
    next: 'Do that step with click, type, form_input or navigate (by target or ref); pass mode: "write" only if no tool can do it',
    effect: "none",
  },
  page_unresponsive: {
    next: 'Reload with navigate (action "reload") or open the page in a new tab; ask the user if it keeps happening.',
    effect: "unknown",
  },
  tab_hidden: {
    next: "Try the screenshot once more; if it fails again, ask the user to bring the window to the front. read_page and get_text work without it.",
    effect: "none",
  },
  not_drawing: {
    next: "Ask the user to bring the browser window to the front (Hermes couldn't), then retry. read_page and get_text work meanwhile.",
    effect: "none",
  },
  window_minimized: {
    next: "Ask the user to restore the window (Hermes tried and it stayed minimized), or use read_page or get_text, which work while minimized.",
    effect: "none",
  },
  timeout: {
    next: "Check the page with get_text or read_page before retrying; call status if the browser seems gone.",
    effect: "unknown",
  },
  wait_timeout: {
    next:
      "Look at the snippet: if the content is still on its way, call wait_for again with a longer timeoutMs; if the " +
      "step that should have caused it didn't happen, redo that step instead of waiting longer.",
    effect: "none",
  },
  not_yet_supported_in_firefox: { next: 'Do this step another way, or pass browser: "chrome".', effect: "none" },
  browser_not_connected: {
    next: "Call status to see which browsers are connected, or ask the user to open this one with the Hermes extension.",
    effect: "none",
  },
  untrusted_input_rejected: {
    next: 'Run this step in Chrome (browser: "chrome"), or ask the user to do it.',
    effect: "none",
  },
  bidi_unavailable: { next: "Retry; the extension falls back to synthetic input.", effect: "none" },
  bidi_failed: { next: "Check the page with read_page before retrying.", effect: "partial" },
  busy: { next: "Ask the user to close the other Hermes session using this browser, then retry.", effect: "none" },
};

/** The guide entry for a code; unknown codes get the internal_error one. */
export function errorGuide(code: string): { next: string; effect: ErrorEffect } {
  return (ERROR_GUIDE as Record<string, { next: string; effect: ErrorEffect }>)[code] ?? ERROR_GUIDE.internal_error;
}

// --- Trusted input in Firefox (WebDriver BiDi) -------------------------------------
//
// The Firefox extension asks its native host for these. The host talks to
// Firefox's WebDriver BiDi endpoint (Firefox started with
// --remote-debugging-port) and sends input.performActions, which pages see as
// isTrusted events. Every safety check runs in the extension first.

export const HostMethods = {
  /** Find a Firefox BiDi endpoint and open a session: BidiConnectResult. */
  BidiConnect: "bidi.connect",
  /** The browsing context whose top document carries the marker: BidiLocateParams -> BidiLocateResult. */
  BidiLocate: "bidi.locate",
  /** input.performActions + input.releaseActions in a context: BidiPerformParams -> {}. */
  BidiPerform: "bidi.perform",
} as const;

/** The attribute the extension briefly sets on a tab's <html> so the host can find its BiDi context. */
export const BIDI_MARKER_ATTRIBUTE = "data-hermes-bidi";

export interface BidiConnectResult {
  available: boolean;
  /** ws:// URL of the session endpoint in use. */
  endpoint?: string;
  browserVersion?: string;
  /** Why trusted input isn't available. */
  reason?: string;
}

export interface BidiLocateParams {
  marker: string;
}

export interface BidiLocateResult {
  context: string;
}

/** One WebDriver BiDi input source and its actions (input.performActions). */
export interface BidiSourceActions {
  type: "pointer" | "key" | "wheel" | "none";
  id: string;
  parameters?: { pointerType: "mouse" };
  actions: Array<Record<string, unknown>>;
}

export interface BidiPerformParams {
  context: string;
  actions: BidiSourceActions[];
}

/**
 * An error a method handler throws on purpose. Its code reaches the caller
 * as-is; any other exception becomes `internal_error`. The message says what
 * went wrong in one sentence, without the next step: that comes from
 * ERROR_GUIDE[code], or from `hint` when this error needs a different one.
 */
export class MethodError extends Error {
  readonly next?: string;
  readonly effect?: ErrorEffect;

  constructor(
    readonly code: string,
    message: string,
    readonly data?: unknown,
    hint: ErrorHint = {},
  ) {
    super(message);
    this.name = "MethodError";
    if (hint.next !== undefined) this.next = hint.next;
    if (hint.effect !== undefined) this.effect = hint.effect;
  }
}

export interface PingResult {
  pong: true;
  version: string;
  /** The user turned on "Allow all sites" (no approval prompts). Absent from 0.1.1 and older. */
  allowAllSites?: boolean;
  /** The browser the extension runs in. Absent from 0.1.3 and older (Chrome only). */
  browser?: BrowserName;
  /** How input reaches the page. Absent from 0.1.3 and older ("trusted"). */
  inputMode?: InputMode;
  /** Firefox: why input is synthetic, or the WebDriver BiDi endpoint trusted input uses. */
  inputNote?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function isRequest(value: unknown): value is Request {
  return isObject(value) && isRequestId(value.id) && typeof value.method === "string";
}

export function isResponse(value: unknown): value is Response {
  return (
    isObject(value) &&
    isRequestId(value.id) &&
    !("method" in value) &&
    ("result" in value || isObject(value.error))
  );
}

export function isEvent(value: unknown): value is Event {
  return isObject(value) && typeof value.event === "string" && !("id" in value);
}

export function isErrorResponse(value: Response): value is ErrorResponse {
  return "error" in value;
}

export function errorResponse(
  id: RequestId,
  code: string,
  message: string,
  data?: unknown,
  hint: ErrorHint = {},
): ErrorResponse {
  const error: ProtocolError = { code, message };
  if (data !== undefined) error.data = data;
  if (hint.next !== undefined) error.next = hint.next;
  if (hint.effect !== undefined) error.effect = hint.effect;
  return { id, error };
}
