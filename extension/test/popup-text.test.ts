import { describe, expect, it } from "vitest";
import { connectionText, sitePolicySummary } from "../src/popup-text.js";

describe("connectionText", () => {
  it("names the browser and says what to do when it isn't connected", () => {
    const t = connectionText({ connected: false, paused: false, pending: 0, browser: "firefox" });
    expect(t).toMatchObject({ state: "disconnected", status: "Disconnected" });
    expect(t.detail).toMatch(/^Firefox isn't connected/);
    expect(t.detail).toMatch(/hermes-browser-control doctor/);
  });

  it("reports connected, with the work under way", () => {
    expect(connectionText({ connected: true, paused: false, pending: 0, browser: "chrome" })).toEqual({
      state: "connected",
      status: "Connected",
      detail: "Chrome is connected to Hermes.",
    });
    expect(connectionText({ connected: true, paused: false, pending: 1, browser: "chrome" }).detail).toMatch(/working on a request/);
    expect(connectionText({ connected: true, paused: false, pending: 3, browser: "chrome" }).detail).toMatch(/working on 3 requests/);
  });

  it("reports paused over connected, and copes without a browser name", () => {
    const t = connectionText({ connected: true, paused: true, pending: 2, browser: undefined });
    expect(t).toMatchObject({ state: "paused", status: "Paused" });
    expect(t.detail).toMatch(/^This browser is connected; .*resume/);
  });
});

describe("sitePolicySummary", () => {
  it("summarises asking, allowed, denied and blocked sites", () => {
    expect(sitePolicySummary({ allowAllSites: false, allowed: 2, denied: 1, blocked: 14 })).toBe(
      "Asks before acting on a new site · 2 allowed · 1 denied · 14 blocklist rules",
    );
    expect(sitePolicySummary({ allowAllSites: false, allowed: 0, denied: 0, blocked: 1 })).toBe(
      "Asks before acting on a new site · 1 blocklist rule",
    );
  });

  it("leaves the unused list out while all sites are allowed", () => {
    expect(sitePolicySummary({ allowAllSites: true, allowed: 5, denied: 0, blocked: 0 })).toBe(
      "Acts on every site without asking · 0 blocklist rules",
    );
  });
});
