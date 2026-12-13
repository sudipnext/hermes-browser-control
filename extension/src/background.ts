// The browser-agnostic background: native connection, handler table, site
// guard, Stop/Pause, overlay, the Hermes tab group and the toolbar badge.
// The entry points (background-chrome.ts, background-firefox.ts) pass in
// their browser's API object and a Driver for the page work.
import {
  APPROVAL_DECISION_MESSAGE_TYPE,
  CONTROL_MESSAGE_TYPE,
  ErrorCodes,
  Events,
  MethodError,
  Methods,
  USER_INPUT_MESSAGE_TYPE,
  USER_REQUEST_ANSWER_MESSAGE_TYPE,
  isHermesGroupTitle,
  LEGACY_NATIVE_HOST_NAME,
  NATIVE_HOST_NAME,
  StorageKeys,
  type ApprovalDecisionMessage,
  type ControlMessage,
  type ControlStatus,
  type Event as ProtocolEvent,
  type UserInputMessage,
  type UserRequestAnswerMessage,
  type UserRequestParams,
  type UserRequestResult,
  isErrorResponse,
  isResponse,
} from "@hermes-browser-control/shared";
import { activityLabel } from "./activity.js";
import { AgentControl, STOPPED_MESSAGE } from "./control.js";
import type { Driver, DriverContext } from "./driver.js";
import { runBatch } from "./batch.js";
import { beginEffects, type EffectsEnv } from "./effects.js";
import { createHandlers, dispatch } from "./handlers.js";
import { NativeConnection } from "./native-connection.js";
import { OverlayManager } from "./overlay-manager.js";
import { SiteGuard, gateHandlers } from "./site-guard.js";
import { HERMES_GROUP_COLOR, TabController, type ChromeLike } from "./tabs.js";
import { WaitForRunner } from "./wait-for.js";
import { Takeover, UserRequests, clampUserTimeoutSec, type UserWaitOutcome } from "./takeover.js";

/** The glow stays on this long after the last request, so it doesn't flicker between calls. */
const ACTIVE_LINGER_MS = 3_000;
/**
 * Ping (the status tool) waits this long at most for the trusted input check:
 * a quick answer (session open, nothing listening on localhost) is reported
 * at once; a slow one doesn't hold the ping up, and a later ping reports it.
 */
const PING_INPUT_WAIT_MS = 250;
/** The popup's wait for the same check. */
const POPUP_INPUT_WAIT_MS = 1_000;

/** The extension API object: `chrome` in Chrome, `browser` in Firefox (same shape, promise-based). */
export type ExtensionApi = typeof chrome;

export function startBackground(api: ExtensionApi, createDriver: (ctx: DriverContext) => Driver): void {
  const log = (...args: unknown[]) => console.log("[hermes]", ...args);

  const tabs = new TabController(api as unknown as ChromeLike);

  /** Mirror of the user's "Allow all sites" setting, for the badge and the control bar. */
  let allowAllSites = false;
  let lastActivity = 0;
  let lingerTimer: ReturnType<typeof setTimeout> | undefined;
  const isActive = () => control.state.pending > 0 || Date.now() - lastActivity < ACTIVE_LINGER_MS;

  const overlay = new OverlayManager(
    {
      inject: async (tabId) => {
        await api.scripting.executeScript({ target: { tabId }, files: ["overlay.js"] });
      },
      send: (tabId, message) => api.tabs.sendMessage(tabId, message),
    },
    (tabId) => ({
      active: isActive(),
      paused: control.state.paused,
      approval: guard.pendingFor(tabId),
      allowAllSites,
      activity: activityLabel(control.current),
      task: tabs.taskLabel,
      takenOver: takeover.isTakenOver(tabId),
      userRequest: userRequests.pendingFor(tabId),
    }),
    log,
  );
  tabs.onTaskChange = () => overlay.broadcast();

  /** The control bar stays on a tab Hermes isn't attached to while the user has it or is asked something. */
  const keepsOverlay = (tabId: number) =>
    takeover.isTakenOver(tabId) || userRequests.pendingFor(tabId) !== null || guard.pendingFor(tabId) !== null;
  /** Take the control bar down if nothing needs it any more. */
  function dropOverlayIfIdle(tabId: number): void {
    if (!driver.isAttached(tabId) && !keepsOverlay(tabId)) overlay.remove(tabId);
  }

  const userRequests = new UserRequests({
    onChange: (tabId) => {
      if (userRequests.pendingFor(tabId)) overlay.add(tabId);
      else dropOverlayIfIdle(tabId);
      overlay.broadcast();
    },
  });

  const takeover = new Takeover({
    agentActive: () => isActive(),
    expectingUser: () => userRequests.anyPending(),
    onChange: (tabId, takenOver) => {
      log(takenOver ? `the user took over tab ${tabId}` : `the user handed tab ${tabId} back`);
      if (takenOver) overlay.add(tabId);
      else dropOverlayIfIdle(tabId);
      overlay.broadcast();
    },
  });

  /** Tell the MCP server about something that happened in the browser. */
  function emit(event: string, data: unknown): void {
    const message: ProtocolEvent = { event, data };
    try {
      connection.send(message);
    } catch (err) {
      log("could not send event", event, err);
    }
  }

  // Requests to the native host (Firefox's trusted input). Their ids are
  // strings, so they can't collide with the host's numeric request ids.
  let nextHostId = 1;
  const hostPending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  function hostRequest(method: string, params?: unknown, timeoutMs = 10_000): Promise<unknown> {
    const id = `ext-${nextHostId++}`;
    return new Promise((resolve, reject) => {
      if (!connection.send({ id, method, params })) {
        reject(new MethodError(ErrorCodes.ExtensionDisconnected, "the native host is not connected"));
        return;
      }
      const timer = setTimeout(() => {
        hostPending.delete(id);
        reject(new MethodError(ErrorCodes.Timeout, `${method}: no answer from the native host within ${timeoutMs} ms`));
      }, timeoutMs);
      hostPending.set(id, { resolve, reject, timer });
    });
  }
  /** A response to one of our host requests: settle it. False for anything else. */
  function settleHostRequest(message: unknown): boolean {
    if (!isResponse(message) || typeof message.id !== "string") return false;
    const waiter = hostPending.get(message.id);
    if (!waiter) return false;
    hostPending.delete(message.id);
    clearTimeout(waiter.timer);
    if (isErrorResponse(message)) waiter.reject(new MethodError(message.error.code, message.error.message));
    else waiter.resolve(message.result);
    return true;
  }
  function dropHostRequests(): void {
    for (const [id, waiter] of hostPending) {
      clearTimeout(waiter.timer);
      // It was sent: it may have run.
      waiter.reject(new MethodError(ErrorCodes.Internal, "the native host disconnected before answering"));
      hostPending.delete(id);
    }
  }

  const driver = createDriver({
    tabs,
    overlay,
    emit,
    hostRequest,
    log,
    userTookOver: (tabId) => takeover.take(tabId, "debugger_canceled"),
    keepsOverlay,
  });

  const guard = new SiteGuard({
    local: api.storage.local,
    session: api.storage.session,
    // The prompt lives in the control bar, so the tab needs the overlay.
    showPrompt: (tabId) => overlay.add(tabId),
    // A refused prompt on a tab Hermes never attached to (Deny, timeout, Stop)
    // leaves nothing for the control bar to show: take it down rather than
    // claim Hermes is controlling the tab.
    onSettled: (tabId, approved) => {
      if (!approved && !driver.isAttached(tabId) && !guard.pendingFor(tabId)) overlay.remove(tabId);
    },
    onChange: () => {
      overlay.broadcast();
      updateBadge();
    },
  });

  const control = new AgentControl({
    onStop: async () => {
      const stopped = new MethodError(ErrorCodes.StoppedByUser, STOPPED_MESSAGE);
      // "Allow once" and "Deny" last until Stop.
      await Promise.all([driver.stop(stopped), guard.reset(stopped)]);
      // Stop ends everything: takeovers and request_user prompts with it.
      userRequests.cancelAll();
      takeover.clear();
    },
    onStopReported: () => driver.stopReported(),
    onChange: () => {
      lastActivity = Date.now();
      overlay.broadcast();
      updateBadge();
      clearTimeout(lingerTimer);
      lingerTimer = setTimeout(() => overlay.broadcast(), ACTIVE_LINGER_MS + 50);
    },
  });

  // Let go of a tab when it leaves the Hermes group; forget closed tabs. A
  // new document needs the overlay injected again.
  api.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === "loading") overlay.navigated(tabId);
    if (change.status === "complete" && overlay.isControlled(tabId)) void overlay.ensure(tabId);
    if (change.groupId === undefined || !driver.isAttached(tabId)) return;
    void tabs.isHermesGroup(change.groupId).then((inGroup) => (inGroup ? undefined : driver.release(tabId)));
  });
  api.tabs.onRemoved.addListener((tabId) => {
    guard.forgetTab(tabId, new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} closed while waiting for site approval`));
    driver.forget(tabId);
    overlay.forget(tabId);
    tabs.forget(tabId);
    takeover.forget(tabId);
    userRequests.cancelTab(tabId);
  });
  // Renaming or removing the group itself also takes its tabs out of Hermes
  // control. The Hermes group keeps its colour.
  api.tabGroups.onUpdated.addListener((group) => {
    if (isHermesGroupTitle(group.title) && group.color !== HERMES_GROUP_COLOR) {
      api.tabGroups.update(group.id, { color: HERMES_GROUP_COLOR }).catch(() => {});
    }
    void (async () => {
      if (await tabs.isHermesGroup(group.id)) return;
      for (const tab of await api.tabs.query({ groupId: group.id })) {
        if (tab.id !== undefined && driver.isAttached(tab.id)) await driver.release(tab.id);
      }
    })();
  });

  // User activity: with Chrome and Firefox both connected, the MCP server
  // defaults to the browser the user touched last.
  const userActivity = () => emit(Events.UserActivity, { at: Date.now() });
  api.windows.onFocusChanged.addListener((windowId) => {
    if (windowId !== api.windows.WINDOW_ID_NONE) userActivity();
  });
  api.tabs.onActivated.addListener(() => userActivity());

  // Effects reports: the driver probes the page, the tabs API sees new and closed tabs.
  const effectsEnv: EffectsEnv | undefined = driver.effects && {
    probe: (tabId, options) => driver.effects!.probe(tabId, options),
    probeIdOfRef: (tabId, ref) => driver.effects!.probeIdOfRef(tabId, ref),
    refsFor: (tabId, ids) => driver.effects!.refsFor(tabId, ids),
    ...(driver.effects.currentDialog ? { currentDialog: (tabId: number) => driver.effects!.currentDialog!(tabId) } : {}),
    tabInfo: async (tabId) => {
      const tab = await api.tabs.get(tabId);
      return { url: tab.url || tab.pendingUrl || "", title: tab.title ?? "", ...(tab.groupId !== undefined ? { groupId: tab.groupId } : {}) };
    },
    isHermesGroup: (groupId) => tabs.isHermesGroup(groupId),
    onTabCreated: (listener) => {
      const fn = (tab: chrome.tabs.Tab) => listener({ ...(tab.id !== undefined ? { id: tab.id } : {}), ...(tab.openerTabId !== undefined ? { openerTabId: tab.openerTabId } : {}) });
      api.tabs.onCreated.addListener(fn);
      return () => api.tabs.onCreated.removeListener(fn);
    },
    onTabRemoved: (listener) => {
      const fn = (tabId: number) => listener(tabId);
      api.tabs.onRemoved.addListener(fn);
      return () => api.tabs.onRemoved.removeListener(fn);
    },
  };
  /** Navigate on a tab Hermes doesn't hold yet only reports the URL: probing it would attach. */
  const startEffects = (tabId: number, method: string, params: unknown) =>
    beginEffects(effectsEnv!, tabId, method, params, {
      probePage: method !== Methods.Navigate || driver.isAttached(tabId),
    });

  const handlers = gateHandlers(
    createHandlers({
      version: api.runtime.getManifest().version,
      browser: driver.browser,
      inputMode: driver.inputMode,
      ...(driver.probeInput ? { inputStatus: () => driver.probeInput!(PING_INPUT_WAIT_MS) } : {}),
      allowAllSites: () => guard.allowAllSites(),
      tabs,
      input: driver.input,
      reader: driver.reader,
      scripts: driver.scripts,
      ...(driver.pageWait && driver.prepareWait
        ? {
            waiter: new WaitForRunner(tabs, {
              prepareWait: (tabId) => driver.prepareWait!(tabId),
              pageWait: (tabId, spec, ref, maxMs) => driver.pageWait!(tabId, spec, ref, maxMs),
              ...(driver.watchSettle ? { watchSettle: (tabId: number) => driver.watchSettle!(tabId) } : {}),
            }),
          }
        : {}),
      ...(driver.devtools ? { devtools: driver.devtools } : {}),
    }),
    guard,
    tabs,
    {
      beforePageWork: (tabId) => driver.beforePageWork(tabId),
      afterAction: (tabId, options) => driver.afterAction(tabId, options),
      ...(driver.watchSettle ? { watchSettle: (tabId: number) => driver.watchSettle!(tabId) } : {}),
      ...(driver.effects ? { effects: (tabId: number, method: string, params: unknown) => startEffects(tabId, method, params) } : {}),
      checkTab: (tabId) => takeover.assertAgent(tabId),
      actionStarted: (tabId) => takeover.actionStarted(tabId),
      actionEnded: (tabId) => takeover.actionEnded(tabId),
    },
  );

  // request_user / wait_user: ask the user to do something in a tab and wait
  // (one slice at a time) for Done or Cancel.
  async function userResult(tabId: number, outcome: UserWaitOutcome): Promise<UserRequestResult> {
    const result: UserRequestResult = { tabId, ...outcome };
    if (outcome.status === "done") {
      const { tabs: list } = await tabs.list().catch(() => ({ tabs: [] }));
      const tab = list.find((t) => t.id === tabId);
      if (tab) result.tab = tab;
    }
    return result;
  }
  handlers.set(Methods.UserRequest, async (params) => {
    const p = (params ?? {}) as Partial<UserRequestParams>;
    const reason = typeof p.reason === "string" ? p.reason.replace(/\s+/g, " ").trim() : "";
    if (!reason) throw new MethodError(ErrorCodes.InvalidParams, "reason must be a non-empty string");
    const tabId = (await tabs.resolveTab(p.tabId)).id!;
    userRequests.start(tabId, reason.slice(0, 300), clampUserTimeoutSec(p.timeoutSec));
    // Show the tab, so the user sees the request.
    await tabs.select({ tabId }).catch(() => {});
    return userResult(tabId, await userRequests.wait(tabId));
  });
  handlers.set(Methods.UserWait, async (params) => {
    const given = (params as { tabId?: unknown } | undefined)?.tabId;
    // The tab may be gone (closing it cancels the request): don't require it.
    const tabId = typeof given === "number" ? given : (await tabs.resolveTab(undefined)).id!;
    return userResult(tabId, await userRequests.wait(tabId));
  });
  // Not supported in this browser: answer before any gate or prompt.
  for (const [method, error] of driver.unsupported) {
    handlers.set(method, () => {
      throw error;
    });
  }
  // batch runs its steps through the gated handlers above, after checking them all.
  handlers.set(Methods.Batch, (params) => {
    const since = control.stopCount;
    return runBatch(params, {
      handlers,
      checkpoint: () => control.checkpoint(since),
      guard,
      tabs,
      unsupported: driver.unsupported,
      ...(driver.effects ? { effects: (tabId: number, method: string, p: unknown) => startEffects(tabId, method, p) } : {}),
      ...(driver.effects?.currentDialog ? { currentDialog: (tabId: number) => driver.effects!.currentDialog!(tabId) } : {}),
    });
  });

  let connected = false;

  function updateBadge(): void {
    const [text, color, title] = !connected
      ? ["off", "#80868b", "Hermes: disconnected"]
      : guard.pending().length > 0
        ? ["?", "#1a73e8", "Hermes: waiting for you to allow a site"]
        : control.state.paused
          ? ["||", "#f9ab00", "Hermes: paused"]
          : allowAllSites
            ? ["all", "#c5221f", "Hermes: connected · all sites allowed"]
            : ["on", "#188038", "Hermes: connected"];
    const icon = !connected ? "off" : allowAllSites ? "all" : "icon";
    void api.action.setIcon({ path: { 16: `icons/${icon}-16.png`, 32: `icons/${icon}-32.png` } }).catch(() => {});
    void api.action.setBadgeText({ text }).catch(() => {});
    void api.action.setBadgeBackgroundColor({ color }).catch(() => {});
    void api.action.setTitle({ title }).catch(() => {});
  }

  const connection = new NativeConnection({
    hostName: NATIVE_HOST_NAME,
    // Installs from before the rename register the host under the old name.
    fallbackHostNames: [LEGACY_NATIVE_HOST_NAME],
    connect: (name) => api.runtime.connectNative(name),
    lastError: () => api.runtime.lastError?.message,
    log,
    onStateChange: (up) => {
      connected = up;
      if (!up) dropHostRequests();
      updateBadge();
    },
    onMessage: (message, port) => {
      if (settleHostRequest(message)) return;
      void control.run(message, (m) => dispatch(handlers, m)).then((response) => {
        if (!response) return;
        try {
          port.postMessage(response);
        } catch (err) {
          // The port closed while the handler ran; the requester gets
          // extension_disconnected from the host.
          log("could not post response", err);
        }
      });
    },
  });

  async function controlStatus(): Promise<ControlStatus> {
    // Firefox: is trusted input (WebDriver BiDi) available? Don't hold the popup up for long.
    const input = driver.probeInput ? await driver.probeInput(POPUP_INPUT_WAIT_MS).catch(() => undefined) : undefined;
    const inputNote = input ? input.inputNote : driver.inputNote;
    const { tabs: list } = await tabs.list().catch(() => ({ tabs: [] }));
    return {
      connected,
      ...control.state,
      tabs: list.map((t) => ({ id: t.id, title: t.title, url: t.url, attached: driver.isAttached(t.id) })),
      approvals: guard.pending(),
      inputMode: input?.inputMode ?? driver.inputMode,
      ...(inputNote ? { inputNote } : {}),
      browser: driver.browser,
      ...(connected ? { hostName: connection.hostName } : {}),
    };
  }

  // Stop / Pause / Resume / status from the control bar and the popup.
  api.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== api.runtime.id) return;
    const decision = message as Partial<ApprovalDecisionMessage> | null;
    if (decision?.type === APPROVAL_DECISION_MESSAGE_TYPE) {
      const { id, decision: answer } = decision;
      if (typeof id !== "string" || (answer !== "once" && answer !== "always" && answer !== "deny")) return;
      void (async () => {
        const known = await guard.decide(id, answer);
        if (known) log(`site approval ${id}: ${answer}`);
        sendResponse(await controlStatus());
      })();
      return true;
    }
    const answer = message as Partial<UserRequestAnswerMessage> | null;
    if (answer?.type === USER_REQUEST_ANSWER_MESSAGE_TYPE) {
      if (typeof answer.id !== "string" || (answer.answer !== "done" && answer.answer !== "cancelled")) return;
      const tabId = userRequests.answer(answer.id, answer.answer);
      if (tabId !== undefined) {
        log(`request_user in tab ${tabId}: ${answer.answer}`);
        // Done hands a taken-over tab back as well.
        if (answer.answer === "done") takeover.handBack(tabId);
      }
      void controlStatus().then(sendResponse);
      return true;
    }
    const input = message as Partial<UserInputMessage> | null;
    if (input?.type === USER_INPUT_MESSAGE_TYPE) {
      const tabId = sender.tab?.id;
      if (tabId !== undefined && overlay.isControlled(tabId) && typeof input.at === "number") {
        takeover.userInput(tabId, input.at);
      }
      return;
    }
    const m = message as Partial<ControlMessage> | null;
    if (m?.type !== CONTROL_MESSAGE_TYPE) return;
    void (async () => {
      const tabId = sender.tab?.id;
      if (m.action === "takeover" || m.action === "handback") {
        if (tabId !== undefined) {
          if (m.action === "takeover") takeover.take(tabId, "control_bar");
          else takeover.handBack(tabId);
        }
      } else if (m.action === "stop") {
        log("stopped by the user");
        await control.stop();
      } else if (m.action === "pause") control.pause();
      else if (m.action === "resume") control.resume();
      sendResponse(await controlStatus());
    })();
    return true;
  });

  // "Allow all sites" is switched in the popup only; the agent can't write it.
  function applyAllowAllSites(on: boolean): void {
    if (on === allowAllSites) return;
    allowAllSites = on;
    log(`allow all sites: ${on ? "on" : "off"}`);
    // Actions waiting on a prompt go ahead.
    if (on) guard.approvePending();
    updateBadge();
    overlay.broadcast();
  }
  api.storage.onChanged.addListener((changes, area) => {
    const change = changes[StorageKeys.AllowAllSites];
    if (area === "local" && change) applyAllowAllSites(change.newValue === true);
  });
  void guard.allowAllSites().then(applyAllowAllSites, () => {});

  updateBadge();

  // An open native messaging port keeps the background alive, so one
  // connection attempt per start is enough; the backoff loop handles drops.
  connection.start();

  api.runtime.onStartup.addListener(() => connection.start());
  api.runtime.onInstalled.addListener(() => connection.start());
}
