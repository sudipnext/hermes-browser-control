import { describe, expect, it, vi } from "vitest";
import { ErrorCodes, type Response } from "@hermes-browser-control/shared";
import { AgentControl } from "../src/control.js";
import { OverlayManager, POINTER_WAIT_MS } from "../src/overlay-manager.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const ok = (id: number | string): Response => ({ id, result: "done" });

describe("AgentControl", () => {
  it("runs requests and passes non-requests and ping straight through", async () => {
    const control = new AgentControl();
    expect(await control.run({ id: 1, method: "click" }, async (m) => ok((m as { id: number }).id))).toEqual(ok(1));
    control.pause();
    expect(await control.run({ id: 2, method: "ping" }, async () => ok(2))).toEqual(ok(2));
    expect(await control.run({ event: "x" }, async () => null)).toBeNull();
  });

  it("Stop answers running requests with stopped_by_user, fails the next one, then recovers", async () => {
    const onStop = vi.fn();
    const onStopReported = vi.fn();
    const control = new AgentControl({ onStop, onStopReported });
    const slow = deferred<Response>();
    const running = control.run({ id: 1, method: "navigate" }, () => slow.promise);
    await tick();
    expect(control.state.pending).toBe(1);
    await control.stop();
    const response = await running;
    expect(response).toMatchObject({ id: 1, error: { code: ErrorCodes.StoppedByUser } });
    expect((response as { error: { message: string } }).error.message).toMatch(/^stopped by user/);
    expect(onStop).toHaveBeenCalledOnce();
    // The handler finishing later doesn't change the answer.
    slow.resolve(ok(1));
    expect(control.state.pending).toBe(0);

    const exec = vi.fn(async () => ok(2));
    expect(await control.run({ id: 2, method: "click" }, exec)).toMatchObject({ error: { code: "stopped_by_user" } });
    expect(exec).not.toHaveBeenCalled();
    expect(onStopReported).toHaveBeenCalledOnce();
    expect(await control.run({ id: 3, method: "click" }, exec)).toEqual(ok(2));
  });

  it("Pause holds new requests until Resume", async () => {
    const changes: boolean[] = [];
    const control = new AgentControl({ onChange: (s) => changes.push(s.paused) });
    control.pause();
    const exec = vi.fn(async () => ok(1));
    const held = control.run({ id: 1, method: "click" }, exec);
    await tick();
    expect(exec).not.toHaveBeenCalled();
    expect(control.state).toEqual({ paused: true, pending: 1 });
    control.resume();
    expect(await held).toEqual(ok(1));
    expect(exec).toHaveBeenCalledOnce();
    expect(changes).toContain(true);
    expect(control.state).toEqual({ paused: false, pending: 0 });
  });

  it("reports the newest pending method as current, null when idle", async () => {
    const control = new AgentControl();
    expect(control.current).toBeNull();
    const a = deferred<Response>();
    const b = deferred<Response>();
    const first = control.run({ id: 1, method: "input.click" }, () => a.promise);
    const second = control.run({ id: 2, method: "page.read" }, () => b.promise);
    await tick();
    expect(control.current).toBe("page.read");
    b.resolve(ok(2));
    await second;
    expect(control.current).toBe("input.click");
    a.resolve(ok(1));
    await first;
    expect(control.current).toBeNull();
  });

  it("Stop during a pause cancels the queued requests without running them, and clears the pause", async () => {
    const control = new AgentControl();
    control.pause();
    const exec = vi.fn(async () => ok(1));
    const queued = [control.run({ id: 1, method: "click" }, exec), control.run({ id: 2, method: "type" }, exec)];
    await tick();
    await control.stop();
    for (const r of await Promise.all(queued)) expect(r).toMatchObject({ error: { code: "stopped_by_user" } });
    expect(exec).not.toHaveBeenCalled();
    expect(control.state.paused).toBe(false);
  });

  it("fails a request held by a long pause with paused_by_user, before the server would time out", async () => {
    const control = new AgentControl({ maxPauseWaitMs: 30 });
    control.pause();
    const exec = vi.fn(async () => ok(1));
    const held = await control.run({ id: 1, method: "click" }, exec);
    expect(held).toMatchObject({ id: 1, error: { code: ErrorCodes.PausedByUser, message: expect.stringMatching(/^paused by user/) } });
    expect(exec).not.toHaveBeenCalled();
    expect(control.state).toEqual({ paused: true, pending: 0 });
    // A later Resume doesn't run it; new requests run again.
    control.resume();
    await tick();
    expect(exec).not.toHaveBeenCalled();
    expect(await control.run({ id: 2, method: "click" }, exec)).toEqual(ok(1));
  });
});

describe("OverlayManager", () => {
  function setup() {
    const sent: Array<[number, unknown]> = [];
    const api = {
      inject: vi.fn(async (_tabId: number) => {}),
      send: vi.fn(async (tabId: number, message: unknown) => {
        sent.push([tabId, message]);
        return {};
      }),
    };
    const overlay = new OverlayManager(api, () => ({
      active: true,
      paused: false,
      approval: null,
      allowAllSites: false,
      activity: "Clicking",
    }));
    return { api, sent, overlay };
  }

  it("injects only into controlled tabs, once per document", async () => {
    const { api, sent, overlay } = setup();
    expect(await overlay.ensure(5)).toBe(false);
    overlay.add(5);
    expect(await overlay.ensure(5)).toBe(true);
    expect(api.inject).toHaveBeenCalledOnce();
    expect(sent[0]).toEqual([
      5,
      { type: "hermes:overlay-state", controlled: true, active: true, paused: false, approval: null, allowAllSites: false, activity: "Clicking" },
    ]);
    overlay.navigated(5);
    await overlay.ensure(5);
    expect(api.inject).toHaveBeenCalledTimes(2);
  });

  it("hides for a capture and shows again; skips tabs without an overlay", async () => {
    const { sent, overlay } = setup();
    const noop = await overlay.hide(9);
    noop();
    expect(sent).toEqual([]);
    overlay.add(5);
    await overlay.ensure(5);
    sent.length = 0;
    const restore = await overlay.hide(5);
    expect(sent).toEqual([[5, { type: "hermes:overlay-visibility", visible: false }]]);
    restore();
    expect(sent[1]).toEqual([5, { type: "hermes:overlay-visibility", visible: true }]);
  });

  it("lets agent input through the control bar and back; never leaves it on after the action", async () => {
    const { sent, overlay, api } = setup();
    const noop = await overlay.passthrough(9);
    noop();
    expect(sent).toEqual([]);
    overlay.add(5);
    await overlay.ensure(5);
    sent.length = 0;
    const restore = await overlay.passthrough(5);
    expect(sent).toEqual([[5, { type: "hermes:overlay-passthrough", passthrough: true }]]);
    restore();
    expect(sent[1]).toEqual([5, { type: "hermes:overlay-passthrough", passthrough: false }]);

    // An injection that only completes after the action ended sends nothing.
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      api.inject.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
      overlay.navigated(5);
      void overlay.ensure(5);
      sent.length = 0;
      const pending = overlay.passthrough(5);
      await vi.advanceTimersByTimeAsync(600);
      const late = await pending;
      late();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.map(([, m]) => (m as { type: string }).type)).toEqual(["hermes:overlay-state"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards pointer events after injecting and removes the overlay when control ends", async () => {
    const { sent, overlay } = setup();
    overlay.add(5);
    overlay.pointer(5, { type: "hermes:pointer", x: 10, y: 20, action: "click" });
    await tick();
    expect(sent.map(([, m]) => (m as { type: string }).type)).toEqual(["hermes:overlay-state", "hermes:pointer"]);
    overlay.remove(5);
    expect(sent.at(-1)).toEqual([
      5,
      { type: "hermes:overlay-state", controlled: false, active: true, paused: false, approval: null, allowAllSites: false, activity: "Clicking" },
    ]);
    expect(overlay.isControlled(5)).toBe(false);
  });

  it("resolves a pointer move when the page says the pointer arrived", async () => {
    const { overlay, api } = setup();
    overlay.add(5);
    await overlay.ensure(5);
    const arrived = deferred<{}>();
    api.send.mockImplementationOnce(() => arrived.promise);
    let done = false;
    const moving = overlay.pointer(5, { type: "hermes:pointer", x: 10, y: 20, action: "click" }).then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    arrived.resolve({ arrived: true });
    await moving;
    expect(done).toBe(true);
  });

  it("never holds an action longer than POINTER_WAIT_MS, nor for a missing page listener", async () => {
    const { overlay, api } = setup();
    overlay.add(5);
    await overlay.ensure(5);
    vi.useFakeTimers();
    try {
      api.send.mockImplementationOnce(() => new Promise(() => {})); // never answers
      let done = false;
      const moving = overlay.pointer(5, { type: "hermes:pointer", x: 1, y: 2, action: "move" }).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(POINTER_WAIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await moving;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    api.send.mockImplementationOnce(() => Promise.reject(new Error("Receiving end does not exist")));
    await overlay.pointer(5, { type: "hermes:pointer", x: 1, y: 2, action: "move" });
  });

  it("doesn't wait for the pointer while the overlay is still being injected", async () => {
    const { overlay, api, sent } = setup();
    let finish!: () => void;
    api.inject.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    overlay.add(5);
    await overlay.pointer(5, { type: "hermes:pointer", x: 1, y: 2, action: "click" });
    expect(sent).toEqual([]);
    // Shown once the overlay is there.
    finish();
    await tick();
    expect(sent.map(([, m]) => (m as { type: string }).type)).toEqual(["hermes:overlay-state", "hermes:pointer"]);
    // After a navigation the next document has to be injected again first.
    overlay.navigated(5);
    api.inject.mockImplementationOnce(() => new Promise<void>(() => {}));
    api.send.mockImplementationOnce(() => new Promise(() => {}));
    await overlay.pointer(5, { type: "hermes:pointer", x: 1, y: 2, action: "click" });
  });
});
