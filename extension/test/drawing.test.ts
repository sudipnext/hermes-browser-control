import { describe, expect, it } from "vitest";
import { DrawingGuard, cdpFrameProbe, frameProbeExpression, type DrawingApi } from "../src/drawing.js";

interface Fake {
  active?: boolean;
  windowState?: string;
  /** Probe answers in order; the last one repeats. */
  frames?: (boolean | null)[];
  /** windows.update rejects. */
  refuse?: boolean;
}

function setup(f: Fake = {}, options: { focusWaitMs?: number; cacheMs?: number } = {}) {
  const calls: string[] = [];
  let probes = 0;
  const frames = f.frames ?? [true];
  const api: DrawingApi = {
    tabs: {
      get: async () => ({ active: f.active ?? true, windowId: 3 }),
      update: async (tabId, props) => {
        calls.push(`tabs.update ${tabId} ${JSON.stringify(props)}`);
      },
    },
    windows: {
      get: async () => ({ state: f.windowState ?? "normal" }),
      update: async (windowId, info) => {
        calls.push(`windows.update ${windowId} ${JSON.stringify(info)}`);
        if (f.refuse) throw new Error("no");
      },
    },
  };
  const guard = new DrawingGuard(
    api,
    async (_tabId, ms) => {
      expect(ms).toBe(150);
      calls.push("probe");
      return frames[Math.min(probes++, frames.length - 1)]!;
    },
    { focusWaitMs: options.focusWaitMs ?? 0, cacheMs: options.cacheMs },
  );
  return { guard, calls, probes: () => probes };
}

describe("DrawingGuard", () => {
  it("leaves a tab that draws alone", async () => {
    const t = setup({ frames: [true] });
    await expect(t.guard.ensure(7, { activate: true })).resolves.toEqual({ drawing: true, focusedWindow: false });
    expect(t.calls).toEqual(["probe"]);
  });

  it("brings a window that doesn't draw to the front, then probes again", async () => {
    const t = setup({ frames: [false, true] });
    await expect(t.guard.ensure(7, { activate: false })).resolves.toEqual({ drawing: true, focusedWindow: true });
    expect(t.calls).toEqual(["probe", 'windows.update 3 {"focused":true}', "probe"]);
  });

  it("keeps probing after raising until a frame arrives", async () => {
    const t = setup({ frames: [false, false, false, true] }, { focusWaitMs: 1_000 });
    await expect(t.guard.ensure(7, { activate: true })).resolves.toEqual({ drawing: true, focusedWindow: true });
    expect(t.probes()).toBe(4);
  });

  it("reports drawing: false when the raised window still doesn't draw", async () => {
    const t = setup({ frames: [false] }, { focusWaitMs: 30 });
    const started = Date.now();
    await expect(t.guard.ensure(7, { activate: true })).resolves.toEqual({ drawing: false, focusedWindow: true });
    expect(Date.now() - started).toBeLessThan(500);
    expect(t.probes()).toBeGreaterThanOrEqual(2);
  });

  it("reports focusedWindow: false when Chrome refuses to focus the window", async () => {
    const t = setup({ frames: [false, true], refuse: true });
    await expect(t.guard.ensure(7, { activate: true })).resolves.toEqual({ drawing: false, focusedWindow: false });
    expect(t.probes()).toBe(1);
  });

  it("trusts a frame for a while: back-to-back actions skip the probe", async () => {
    const t = setup({ frames: [true] }, { cacheMs: 1_000 });
    await t.guard.ensure(7, { activate: true });
    await t.guard.ensure(7, { activate: false });
    expect(t.probes()).toBe(1);
    t.guard.forget(7);
    await t.guard.ensure(7, { activate: true });
    expect(t.probes()).toBe(2);
  });

  it("doesn't cache a tab that didn't draw", async () => {
    const t = setup({ frames: [false, false, false, true] }, { cacheMs: 1_000 });
    await t.guard.ensure(7, { activate: true });
    await t.guard.ensure(7, { activate: true });
    expect(t.probes()).toBe(4);
  });

  it("raises nothing when the page can't tell (probe unanswered)", async () => {
    const t = setup({ frames: [null] });
    await expect(t.guard.ensure(7, { activate: true })).resolves.toEqual({ drawing: null, focusedWindow: false });
    expect(t.calls).toEqual(["probe"]);
  });

  describe("background tab", () => {
    it("input makes the tab active and raises its window without probing first", async () => {
      const t = setup({ active: false, frames: [true] });
      await expect(t.guard.ensure(7, { activate: true })).resolves.toEqual({ drawing: true, focusedWindow: true });
      expect(t.calls).toEqual(['tabs.update 7 {"active":true}', 'windows.update 3 {"focused":true}', "probe"]);
    });

    it("a screenshot doesn't switch tabs or probe", async () => {
      const t = setup({ active: false, frames: [false] });
      await expect(t.guard.ensure(7, { activate: false })).resolves.toEqual({ drawing: null, focusedWindow: false });
      expect(t.calls).toEqual([]);
    });

    it("a screenshot restores a minimized window, still without switching tabs", async () => {
      const t = setup({ active: false, windowState: "minimized" });
      await expect(t.guard.ensure(7, { activate: false })).resolves.toEqual({ drawing: null, focusedWindow: true });
      expect(t.calls).toEqual(['windows.update 3 {"focused":true,"state":"normal"}']);
    });
  });

  it("restores a minimized window of the active tab", async () => {
    const t = setup({ windowState: "minimized", frames: [true] });
    await expect(t.guard.ensure(7, { activate: false })).resolves.toEqual({ drawing: true, focusedWindow: true });
    expect(t.calls).toEqual(['windows.update 3 {"focused":true,"state":"normal"}', "probe"]);
  });
});

describe("cdpFrameProbe", () => {
  const sessions = (answer: () => Promise<unknown>) => {
    const sent: { method: string; params?: Record<string, unknown> }[] = [];
    return {
      sent,
      send: async <T>(_tabId: number, method: string, params?: object): Promise<T> => {
        sent.push({ method, params: params as Record<string, unknown> });
        return (await answer()) as T;
      },
    };
  };

  it("evaluates one requestAnimationFrame in the page, awaiting it", async () => {
    const s = sessions(async () => ({ result: { value: true } }));
    await expect(cdpFrameProbe(s)(7, 150)).resolves.toBe(true);
    expect(s.sent).toEqual([
      {
        method: "Runtime.evaluate",
        params: { expression: frameProbeExpression(150), awaitPromise: true, returnByValue: true, silent: true },
      },
    ]);
  });

  it("reports false when no frame came", async () => {
    await expect(cdpFrameProbe(sessions(async () => ({ result: { value: false } })))(7, 150)).resolves.toBe(false);
  });

  it("reports null when the page errs or doesn't answer", async () => {
    await expect(cdpFrameProbe(sessions(() => Promise.reject(new Error("dialog"))))(7, 150)).resolves.toBeNull();
    const started = Date.now();
    await expect(cdpFrameProbe(sessions(() => new Promise(() => {})))(7, 10)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("the probe expression resolves true on a frame and false without one", async () => {
    const run = async (raf: (cb: () => void) => void) =>
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      (new Function("requestAnimationFrame", `return ${frameProbeExpression(20)}`) as (r: typeof raf) => Promise<boolean>)(raf);
    await expect(run((cb) => setTimeout(cb, 1))).resolves.toBe(true);
    await expect(run(() => {})).resolves.toBe(false);
  });
});
