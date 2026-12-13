// The bench/fixtures server from the harness: every fixture page is served,
// the delayed and long-poll endpoints behave, and close() doesn't hang on
// open long-polls. No browser needed.
import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixturesDir, startFixtureServer, type FixtureServer } from "./harness.js";

describe("bench fixture server", () => {
  let fixtures: FixtureServer;

  beforeAll(async () => {
    fixtures = await startFixtureServer();
  });

  afterAll(async () => {
    await fixtures?.close();
  });

  it("serves every fixture page and 404s anything else", async () => {
    const pages = readdirSync(fixturesDir).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThanOrEqual(10);
    for (const page of pages) {
      const res = await fetch(fixtures.url(page));
      expect(res.status, page).toBe(200);
      expect(await res.text()).toMatch(/^<!doctype html>/);
    }
    expect((await fetch(`${fixtures.origin}/../package.json`)).status).toBe(404);
    expect((await fetch(fixtures.url("missing.html"))).status).toBe(404);
    expect(fixtures.crossOrigin).toBe(fixtures.origin.replace("127.0.0.1", "localhost"));
  });

  it("answers /api/results after the delay", async () => {
    const started = Date.now();
    const res = await fetch(`${fixtures.origin}/api/results?delay=300`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    const body = (await res.json()) as { results: Array<{ title: string }> };
    expect(body.results.map((r) => r.title)).toEqual(["Result 1", "Result 2", "Result 3"]);
  });

  it("holds /api/poll open, and close() still returns promptly", async () => {
    const poll = fetch(`${fixtures.origin}/api/poll`).then(
      () => "answered",
      () => "aborted",
    );
    const early = await Promise.race([poll, new Promise((r) => setTimeout(() => r("open"), 300))]);
    expect(early).toBe("open");
    const started = Date.now();
    await fixtures.close();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await poll).toBe("aborted");
    fixtures = await startFixtureServer();
  });
});
