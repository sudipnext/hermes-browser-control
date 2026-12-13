// What a Chrome tab is doing, from DevTools protocol events: main-frame
// navigation (frameStartedLoading/frameStoppedLoading, frameNavigated,
// lifecycle networkIdle for the current loader) and the requests in flight
// (Network.*). Feeds the settle policy (settle.ts) through SettleWatch.
import { SETTLE, asDomQuiet, pageQuietExpression, type ActivityState, type DomQuiet, type SettleWatch } from "./settle.js";

/** Request types that never hold a settle: streams and sockets. */
const IGNORED_TYPES = new Set(["WebSocket", "EventSource"]);

interface TabState {
  mainFrameId?: string;
  loaderId?: string;
  loading: boolean;
  /** networkIdle seen for the current loader. */
  networkIdle: boolean;
  /** requestId -> when we saw it start (ms since epoch) and the document it belongs to. */
  requests: Map<string, { start: number; loaderId?: string }>;
  watches: Set<CdpWatch>;
}

export interface CdpActivityDeps {
  /** Runtime.evaluate in the tab; rejects with DialogInterrupt when a dialog opens. */
  evaluate(tabId: number, expression: string): Promise<unknown>;
  /** The dialog open in the tab, if any. */
  dialogOpen(tabId: number): boolean;
  /** Clock and request age limit, for tests. */
  longRequestMs?: number;
}

export class CdpActivity {
  private readonly tabs = new Map<number, TabState>();

  constructor(private readonly deps: CdpActivityDeps) {}

  private tab(tabId: number): TabState {
    let t = this.tabs.get(tabId);
    if (!t) this.tabs.set(tabId, (t = { loading: false, networkIdle: false, requests: new Map(), watches: new Set() }));
    return t;
  }

  /** The main frame's id, from Page.getFrameTree right after attaching. */
  setMainFrame(tabId: number, frameId: string, loaderId?: string): void {
    const t = this.tab(tabId);
    t.mainFrameId ??= frameId;
    if (loaderId && !t.loaderId) t.loaderId = loaderId;
  }

  private isMain(t: TabState, frameId: unknown): boolean {
    // Until the main frame is known, any frame might be it: waiting too long beats missing a navigation.
    return typeof frameId === "string" && (t.mainFrameId === undefined || t.mainFrameId === frameId);
  }

  /** Feed every CDP event of the tab here. */
  event(tabId: number, method: string, params: Record<string, unknown> = {}): void {
    const t = this.tab(tabId);
    let changed = false;
    let navigated = false;
    switch (method) {
      case "Page.frameStartedLoading":
        if (this.isMain(t, params.frameId)) {
          t.loading = true;
          t.networkIdle = false;
          navigated = changed = true;
        }
        break;
      case "Page.frameStoppedLoading":
        if (this.isMain(t, params.frameId) && t.loading) {
          t.loading = false;
          changed = true;
        }
        break;
      case "Page.frameNavigated": {
        const frame = (params.frame ?? {}) as { id?: string; parentId?: string; loaderId?: string };
        if (frame.parentId === undefined && typeof frame.id === "string") {
          t.mainFrameId = frame.id;
          if (frame.loaderId !== t.loaderId) {
            t.loaderId = frame.loaderId;
            t.networkIdle = false;
            // Requests of the old document are gone with it.
            for (const [id, r] of t.requests) if (r.loaderId && r.loaderId !== frame.loaderId) t.requests.delete(id);
          }
          changed = true;
        }
        break;
      }
      case "Page.lifecycleEvent":
        if (this.isMain(t, params.frameId)) {
          if (params.name === "init") {
            t.loaderId = params.loaderId as string;
            t.networkIdle = false;
            changed = true;
          } else if (params.name === "networkIdle" && (!t.loaderId || params.loaderId === t.loaderId)) {
            t.networkIdle = true;
            changed = true;
          }
        }
        break;
      case "Page.javascriptDialogOpening":
        for (const w of t.watches) w.dialogSeen = true;
        changed = true;
        break;
      case "Network.requestWillBeSent": {
        const id = params.requestId as string;
        if (typeof id !== "string" || IGNORED_TYPES.has(params.type as string)) break;
        // A redirect keeps its requestId: keep the first start time.
        if (!t.requests.has(id)) t.requests.set(id, { start: Date.now(), loaderId: params.loaderId as string | undefined });
        if (params.type === "Document" && this.isMain(t, params.frameId) && params.requestId === params.loaderId) {
          navigated = true;
        }
        changed = true;
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        if (t.requests.delete(params.requestId as string)) changed = true;
        break;
      default:
        return;
    }
    if (navigated) for (const w of t.watches) w.navigated = true;
    if (changed) for (const w of [...t.watches]) w.changed();
  }

  /** The session ended or the tab closed. */
  forget(tabId: number): void {
    const t = this.tabs.get(tabId);
    if (!t) return;
    this.tabs.delete(tabId);
    for (const w of [...t.watches]) w.changed();
  }

  /** Relevant requests in flight (streams, sockets and long polls don't count); and when the next one ages out. */
  inFlight(tabId: number): { count: number; nextExpiry?: number } {
    const t = this.tabs.get(tabId);
    if (!t) return { count: 0 };
    const limit = this.deps.longRequestMs ?? SETTLE.longRequestMs;
    const now = Date.now();
    let count = 0;
    let nextExpiry: number | undefined;
    for (const r of t.requests.values()) {
      const expires = r.start + limit;
      if (expires <= now) continue;
      count++;
      nextExpiry = nextExpiry === undefined ? expires : Math.min(nextExpiry, expires);
    }
    return { count, nextExpiry };
  }

  snapshot(tabId: number): { loading: boolean; networkIdle: boolean } {
    const t = this.tabs.get(tabId);
    return { loading: t?.loading ?? false, networkIdle: t?.networkIdle ?? false };
  }

  watch(tabId: number): SettleWatch {
    const t = this.tab(tabId);
    const w = new CdpWatch(this, tabId, this.deps, () => t.watches.delete(w));
    t.watches.add(w);
    return w;
  }
}

class CdpWatch implements SettleWatch {
  readonly seesRequests = true;
  navigated = false;
  dialogSeen = false;
  private readonly listeners = new Set<() => void>();
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly activity: CdpActivity,
    private readonly tabId: number,
    private readonly deps: CdpActivityDeps,
    private readonly onDispose: () => void,
  ) {}

  changed(): void {
    for (const l of [...this.listeners]) l();
  }

  state(): ActivityState {
    const { count, nextExpiry } = this.activity.inFlight(this.tabId);
    // A request that turns into a long poll stops counting without an event: wake the waiters then.
    if (nextExpiry !== undefined && this.listeners.size > 0 && this.expiryTimer === undefined) {
      this.expiryTimer = setTimeout(() => {
        this.expiryTimer = undefined;
        this.changed();
      }, Math.max(0, nextExpiry - Date.now()) + 1);
    }
    const { loading, networkIdle } = this.activity.snapshot(this.tabId);
    return {
      navigating: loading,
      navigated: this.navigated,
      networkIdle: this.navigated && networkIdle,
      dialog: this.dialogSeen || this.deps.dialogOpen(this.tabId),
      inFlight: count,
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async domQuiet(quietMs: number, maxMs: number): Promise<DomQuiet> {
    try {
      return asDomQuiet(await this.deps.evaluate(this.tabId, pageQuietExpression(quietMs, maxMs)));
    } catch (err) {
      return (err as { name?: string })?.name === "DialogInterrupt" ? "dialog" : "gone";
    }
  }

  dispose(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.listeners.clear();
    this.onDispose();
  }
}
