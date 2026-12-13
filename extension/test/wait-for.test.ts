import { ErrorCodes, MethodError } from "@hermes-browser-control/shared";
import { describe, expect, it } from "vitest";
import type { ActivityState, SettleWatch } from "../src/settle.js";
import { WaitForRunner, type PageWaitOutcome, type PageWaitSpec, type WaitForDriver } from "../src/wait-for.js";

const TAB = { id: 7, url: "https://x.test/", title: "X" };

/** A settle watch whose state the test drives. */
class FakeWatch implements SettleWatch {
  readonly seesRequests = true;
  s: ActivityState = { navigating: false, navigated: false, networkIdle: false, dialog: false, inFlight: 0 };
  private readonly listeners = new Set<() => void>();
  disposed = false;
  set(patch: Partial<ActivityState>): void {
    this.s = { ...this.s, ...patch };
    for (const l of [...this.listeners]) l();
  }
  state(): ActivityState {
    return this.s;
  }
  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  domQuiet(): Promise<"quiet"> {
    return Promise.resolve("quiet");
  }
  dispose(): void {
    this.disposed = true;
  }
}

type Answer = PageWaitOutcome | "gone" | Error;

function runner(answers: Answer[], watch?: SettleWatch) {
  const calls: Array<{ spec: PageWaitSpec; ref: string | undefined; maxMs: number }> = [];
  const driver: WaitForDriver = {
    prepareWait: async () => {},
    pageWait: async (_tabId, spec, ref, maxMs) => {
      calls.push({ spec: { ...spec }, ref, maxMs });
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    ...(watch ? { watchSettle: () => watch } : {}),
  };
  const r = new WaitForRunner({ resolveTab: async () => TAB }, driver);
  return { r, calls };
}

const OK: PageWaitOutcome = { ok: true, url: "https://x.test/done", title: "Done" };

async function rejection(p: Promise<unknown>): Promise<MethodError> {
  try {
    await p;
  } catch (err) {
    return err as MethodError;
  }
  throw new Error("expected a rejection");
}

describe("WaitForRunner", () => {
  it("returns what matched, where and how long it took", async () => {
    const { r, calls } = runner([OK]);
    const out = await r.waitFor({ text: "Saved", url: "*/done" });
    expect(out).toMatchObject({ tabId: 7, matched: ['text "Saved"', 'url "*/done"'], url: "https://x.test/done", title: "Done" });
    expect(out.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(calls[0]!.spec).toEqual({ text: "Saved", url: { source: "^.*/done$", flags: "" } });
    expect(calls[0]!.maxMs).toBeGreaterThan(9_000);
  });

  it("runs the page check again when a navigation took the document away", async () => {
    const { r, calls } = runner(["gone", "gone", OK]);
    await r.waitFor({ url: "/done" });
    expect(calls).toHaveLength(3);
  });

  it("times out with the pending conditions, the page and a snippet, as wait_timeout", async () => {
    const { r } = runner([
      { ok: false, url: "https://x.test/s", title: "Search", pending: ["text"], snippet: "Results for sho…" },
    ]);
    const err = await rejection(r.waitFor({ text: "Results for shoes", title: "Search", timeoutMs: 50 }));
    expect(err.code).toBe(ErrorCodes.WaitTimeout);
    expect(err.message).toContain('text "Results for shoes" still didn\'t hold (title "Search" did)');
    expect(err.message).toContain('"Search" at https://x.test/s');
    expect(err.message).toContain("Results for sho…");
    expect(err.data).toMatchObject({ tabId: 7, pending: ['text "Results for shoes"'], snippet: "Results for sho…" });
  });

  it("turns an invalid selector into invalid_params", async () => {
    const { r } = runner([{ ok: false, invalidSelector: "div[: bad" }]);
    const err = await rejection(r.waitFor({ selector: "div[" }));
    expect(err.code).toBe(ErrorCodes.InvalidParams);
  });

  it("counts refGone as met when the page navigated away from the ref", async () => {
    const { r, calls } = runner([new MethodError(ErrorCodes.StaleRef, "stale"), OK]);
    const out = await r.waitFor({ refGone: "e3" });
    expect(out.matched).toEqual(["refGone e3 (the page navigated)"]);
    // The second look only fetches where the page is.
    expect(calls[1]!.ref).toBeUndefined();
  });

  it("passes stale_ref through for ref (it can't come back)", async () => {
    const { r } = runner([new MethodError(ErrorCodes.StaleRef, "stale")]);
    expect((await rejection(r.waitFor({ ref: "e3" }))).code).toBe(ErrorCodes.StaleRef);
  });

  it("waits for no request in flight for 500 ms when the watch sees requests", async () => {
    const watch = new FakeWatch();
    watch.set({ inFlight: 2 });
    const { r, calls } = runner([OK], watch);
    const t0 = Date.now();
    const done = r.waitFor({ networkIdle: true });
    setTimeout(() => watch.set({ inFlight: 0 }), 200);
    const out = await done;
    expect(out.matched).toEqual(["networkIdle"]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(690);
    // networkIdle alone needs no page check beyond reading the url and title.
    expect(calls.every((c) => Object.keys(c.spec).length === 0)).toBe(true);
    expect(watch.disposed).toBe(true);
  });

  it("times out on networkIdle when requests never finish", async () => {
    const watch = new FakeWatch();
    watch.set({ inFlight: 1 });
    const { r } = runner([OK], watch);
    const err = await rejection(r.waitFor({ networkIdle: true, timeoutMs: 100 }));
    expect(err.code).toBe(ErrorCodes.WaitTimeout);
    expect((err.data as { pending: string[] }).pending).toEqual(["networkIdle"]);
  });

  it("checks networkIdle in the page when the watch can't see requests (Firefox)", async () => {
    const { r, calls } = runner([OK]);
    await r.waitFor({ networkIdle: true, text: "x" });
    expect(calls[0]!.spec).toEqual({ text: "x", resourceQuietMs: 500 });
  });
});
