import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MethodError, hermesGroupTitle, isHermesGroupTitle, taskLabel } from "@hermes-browser-control/shared";
import { Takeover, UserRequests, clampUserTimeoutSec } from "../src/takeover.js";

describe("task label", () => {
  it("flattens whitespace and keeps short labels", () => {
    expect(taskLabel("  Filing\n expense   report ")).toBe("Filing expense report");
    expect(taskLabel(undefined)).toBe("");
  });

  it("cuts long labels at a word with an ellipsis", () => {
    const label = taskLabel("Comparing prices for noise cancelling headphones across three online stores");
    expect(label.length).toBeLessThanOrEqual(40);
    expect(label.endsWith("…")).toBe(true);
    expect(label).toBe("Comparing prices for noise cancelling…");
  });

  it("builds and recognises Hermes group titles", () => {
    expect(hermesGroupTitle()).toBe("Hermes");
    expect(hermesGroupTitle("Filing expense report")).toBe("Hermes · Filing expense report");
    expect(isHermesGroupTitle("Hermes")).toBe(true);
    expect(isHermesGroupTitle("Hermes · Filing expense report")).toBe(true);
    expect(isHermesGroupTitle("Hermes 2")).toBe(false);
    expect(isHermesGroupTitle("Work")).toBe(false);
    expect(isHermesGroupTitle(undefined)).toBe(false);
  });
});

describe("Takeover", () => {
  let now = 1_000_000;
  let active = true;
  let expecting = false;
  let changes: [number, boolean][];
  let takeover: Takeover;

  beforeEach(() => {
    now = 1_000_000;
    active = true;
    expecting = false;
    changes = [];
    takeover = new Takeover({
      agentActive: () => active,
      expectingUser: () => expecting,
      onChange: (tabId, taken) => changes.push([tabId, taken]),
      now: () => now,
      actionGraceMs: 500,
    });
  });

  function codeOf(fn: () => void): string | null {
    try {
      fn();
      return null;
    } catch (err) {
      expect(err).toBeInstanceOf(MethodError);
      return (err as MethodError).code;
    }
  }

  it("takes over from the control bar and refuses calls until handed back", () => {
    expect(codeOf(() => takeover.assertAgent(1))).toBeNull();
    expect(takeover.take(1, "control_bar")).toBe(true);
    expect(takeover.take(1, "control_bar")).toBe(false);
    expect(codeOf(() => takeover.assertAgent(1))).toBe("user_took_over");
    // Other tabs are unaffected.
    expect(codeOf(() => takeover.assertAgent(2))).toBeNull();
    try {
      takeover.assertAgent(1);
    } catch (err) {
      expect((err as Error).message).toMatch(/pressed Take over in the Hermes control bar/);
    }
    expect(takeover.handBack(1)).toBe(true);
    expect(takeover.handBack(1)).toBe(false);
    expect(codeOf(() => takeover.assertAgent(1))).toBeNull();
    expect(changes).toEqual([
      [1, true],
      [1, false],
    ]);
  });

  it("names Chrome's debugging banner when the user cancelled it", () => {
    takeover.take(3, "debugger_canceled");
    expect(() => takeover.assertAgent(3)).toThrow(/Cancel on Chrome's debugging banner/);
    expect(takeover.source(3)).toBe("debugger_canceled");
  });

  it("treats the user's input while the agent works as a takeover", () => {
    expect(takeover.userInput(1, now)).toBe(true);
    expect(takeover.isTakenOver(1)).toBe(true);
    expect(() => takeover.assertAgent(1)).toThrow(/clicked or typed in the page/);
  });

  it("ignores input while the agent is idle", () => {
    active = false;
    expect(takeover.userInput(1, now)).toBe(false);
    expect(takeover.isTakenOver(1)).toBe(false);
  });

  it("ignores input while a request_user prompt is up", () => {
    expecting = true;
    expect(takeover.userInput(1, now)).toBe(false);
  });

  it("ignores the agent's own input during and just after an action on that tab", () => {
    takeover.actionStarted(1);
    expect(takeover.userInput(1, now)).toBe(false);
    takeover.actionEnded(1);
    // A late event from the agent's click.
    expect(takeover.userInput(1, now + 400)).toBe(false);
    // Input on another tab while the agent works is the user's.
    expect(takeover.userInput(2, now + 400)).toBe(true);
    // After the grace period it is the user's as well.
    now += 2_000;
    expect(takeover.userInput(1, now)).toBe(true);
  });

  it("counts overlapping actions", () => {
    takeover.actionStarted(1);
    takeover.actionStarted(1);
    takeover.actionEnded(1);
    now += 5_000;
    expect(takeover.userInput(1, now)).toBe(false);
    takeover.actionEnded(1);
    now += 5_000;
    expect(takeover.userInput(1, now)).toBe(true);
  });

  it("forgets closed tabs and clears everything on Stop", () => {
    takeover.take(1, "control_bar");
    takeover.take(2, "user_input");
    takeover.forget(1);
    expect(takeover.takenOverTabs()).toEqual([2]);
    takeover.clear();
    expect(takeover.takenOverTabs()).toEqual([]);
    expect(changes).toEqual([
      [1, true],
      [2, true],
      [1, false],
      [2, false],
    ]);
  });
});

describe("UserRequests", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("clamps timeoutSec", () => {
    expect(clampUserTimeoutSec(undefined)).toBe(300);
    expect(clampUserTimeoutSec(-1)).toBe(300);
    expect(clampUserTimeoutSec(10)).toBe(10);
    expect(clampUserTimeoutSec(5_000)).toBe(900);
  });

  it("returns done when the user presses Done", async () => {
    const changed: number[] = [];
    const requests = new UserRequests({ onChange: (tabId) => changed.push(tabId), sliceMs: 10_000 });
    const id = requests.start(7, "Please log in, then press Done", 300);
    expect(requests.pendingFor(7)).toEqual({ id, reason: "Please log in, then press Done" });
    expect(requests.anyPending()).toBe(true);
    const waiting = requests.wait(7);
    expect(requests.answer(id, "done")).toBe(7);
    await expect(waiting).resolves.toEqual({ status: "done", reason: "Please log in, then press Done" });
    expect(requests.pendingFor(7)).toBeNull();
    expect(changed).toEqual([7, 7]);
    // Reported once; then there's nothing to wait for.
    await expect(requests.wait(7)).rejects.toThrow(/no request_user is waiting in tab 7/);
  });

  it("returns waiting after one slice, then the answer to wait_user", async () => {
    const requests = new UserRequests({ sliceMs: 1_000 });
    const id = requests.start(1, "Solve the captcha", 300);
    const first = requests.wait(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(first).resolves.toEqual({ status: "waiting", reason: "Solve the captcha", remainingSec: 299 });
    // Answered between calls: the next wait reports it right away.
    requests.answer(id, "cancelled");
    await expect(requests.wait(1)).resolves.toEqual({ status: "cancelled", reason: "Solve the captcha" });
  });

  it("times out", async () => {
    const requests = new UserRequests({ sliceMs: 60_000 });
    requests.start(1, "Confirm the payment", 5);
    const waiting = requests.wait(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(waiting).resolves.toEqual({ status: "timeout", reason: "Confirm the payment" });
  });

  it("cancels when the tab closes, on Stop, or when a new request replaces it", async () => {
    const requests = new UserRequests({ sliceMs: 60_000 });
    requests.start(1, "a", 300);
    const closed = requests.wait(1);
    requests.cancelTab(1);
    await expect(closed).resolves.toMatchObject({ status: "cancelled" });

    const first = requests.start(2, "first", 300);
    const replaced = requests.wait(2);
    requests.start(2, "second", 300);
    await expect(replaced).resolves.toMatchObject({ status: "cancelled", reason: "first" });
    expect(requests.answer(first, "done")).toBeUndefined();
    expect(requests.pendingFor(2)?.reason).toBe("second");

    const stopped = requests.wait(2);
    requests.cancelAll();
    await expect(stopped).resolves.toMatchObject({ status: "cancelled", reason: "second" });
    expect(requests.anyPending()).toBe(false);
  });
});
