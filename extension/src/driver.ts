// The browser-specific half of the extension. The shared core (handlers,
// site guard, Stop/Pause, overlay, tab group, badge, native connection) runs
// the same in every browser; a Driver does the page work:
//   CdpDriver (Chrome): chrome.debugger / CDP, trusted input.
//   DomDriver (Firefox): scripting.executeScript and tabs.captureVisibleTab.
import type { BrowserName, InputMode, MethodError } from "@hermes-browser-control/shared";
import type { EffectsEnv } from "./effects.js";
import type { DevtoolsHandlers, InputHandlers, ReaderHandlers, ScriptHandlers } from "./handlers.js";
import type { OverlayManager } from "./overlay-manager.js";
import type { SettleWatch } from "./settle.js";
import type { PageWaitOutcome, PageWaitSpec } from "./wait-for.js";
import type { TabController } from "./tabs.js";

/** The page side of effects reports: the probe, refs, and (Firefox) dialogs seen. */
export type DriverEffects = Pick<EffectsEnv, "probe" | "probeIdOfRef" | "refsFor" | "currentDialog">;

export interface DriverContext {
  tabs: TabController;
  overlay: OverlayManager;
  /** Tell the MCP server about something that happened (dialogs). */
  emit(event: string, data: unknown): void;
  /** Ask the native host something (Firefox: trusted input over WebDriver BiDi). */
  hostRequest(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  log(...args: unknown[]): void;
  /** The user took the tab over by cancelling the browser's own control (Chrome's debugging banner). */
  userTookOver?(tabId: number): void;
  /** The tab keeps its control bar even without the agent attached (taken over, or a request_user prompt). */
  keepsOverlay?(tabId: number): boolean;
}

export interface Driver {
  readonly browser: BrowserName;
  /** How input reaches pages right now (Firefox: synthetic until WebDriver BiDi works). */
  readonly inputMode: InputMode;
  /** Why input is synthetic, or where trusted input comes from. */
  readonly inputNote?: string;
  /**
   * Check again how input will reach pages (status, popup), waiting at most
   * `waitMs` for the answer: after that, what's known now.
   */
  probeInput?(waitMs: number): Promise<{ inputMode: InputMode; inputNote?: string }>;
  readonly input: InputHandlers;
  readonly reader: ReaderHandlers;
  readonly scripts: ScriptHandlers;
  /** Console and network capture; without it read_console and read_network belong in `unsupported`. */
  readonly devtools?: DevtoolsHandlers;
  /**
   * Methods this driver can't do yet. They answer at once with an error
   * naming the browser, before any approval prompt.
   */
  readonly unsupported: ReadonlyMap<string, MethodError>;
  /** Hermes holds the tab (CDP attached, or page work done in Firefox): the control bar stays. */
  isAttached(tabId: number): boolean;
  /** Before a read or an approved action: make sure the page can answer. */
  beforePageWork(tabId: number): Promise<unknown>;
  /**
   * Start watching the tab just before an action, so the page's reaction
   * can be waited for after it (settle.ts). Undefined: nothing to watch with.
   */
  watchSettle?(tabId: number): SettleWatch | undefined;
  /** wait_for: get the tab ready for page work without stopping a pending navigation. */
  prepareWait?(tabId: number): Promise<void>;
  /** wait_for: run pageWaitFor in the tab ("gone": the document went away first). See wait-for.ts. */
  pageWait?(tabId: number, spec: PageWaitSpec, ref: string | undefined, maxMs: number): Promise<PageWaitOutcome | "gone">;
  /**
   * After an action: throws DialogInterrupt if the action opened a dialog.
   * `settled`: the action already waited for the page to settle.
   */
  afterAction(tabId: number, options?: { settled?: boolean }): Promise<void>;
  /** The page side of effects reports (effects.ts); without it actions report none. */
  readonly effects?: DriverEffects;
  /** The tab left the Hermes group: let go of it. */
  release(tabId: number): Promise<void>;
  /** The tab closed. */
  forget(tabId: number): void;
  /** Stop: refuse page work with `stopped` until stopReported, and let go of every tab. */
  stop(stopped: MethodError): Promise<void>;
  stopReported(): void;
}
