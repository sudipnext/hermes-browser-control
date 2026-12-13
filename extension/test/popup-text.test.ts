import { describe, expect, it } from "vitest";
import { connectionText, sitePolicySummary } from "../src/popup-text.js";

describe("connectionText", () => {
  it("names the browser and says what to do when it isn't connected", () => {
    const t = connectionText({ connected: false, paused: false, browser: "firefox" });
    expect(t).toMatchObject({ state: "disconnected", status: "Disconnected" });
    expect(t.detail).toMatch(/^Firefox isn't connected/);
    expect(t.detail).toMatch(/hermes-browser-control doctor/);
  });

  it("reports connected in one steady line", () => {
    expect(connectionText({ connected: true, paused: false, browser: "chrome" })).toEqual({
      state: "connected",
      status: "Connected",
      detail: "Chrome is connected to Hermes.",
    });
  });

  it("reports paused over connected, and copes without a browser name", () => {
    const t = connectionText({ connected: true, paused: true, browser: undefined });
    expect(t).toMatchObject({ state: "paused", status: "Paused" });
    expect(t.detail).toMatch(/^This browser is connected; .*resume/);
  });
});

describe("sitePolicySummary", () => {
  it("summarises asking, allowed, denied and blocked sites", () => {
    expect(sitePolicySummary({ allowAllSites: false, allowed: 2, denied: 1, blocked: 14 })).toBe(
      "Asks before new sites · 2 allowed · 1 denied · 14 blocklist rules",
    );
    expect(sitePolicySummary({ allowAllSites: false, allowed: 0, denied: 0, blocked: 1 })).toBe(
      "Asks before new sites · 1 blocklist rule",
    );
  });

  it("leaves the unused list out while all sites are allowed", () => {
    expect(sitePolicySummary({ allowAllSites: true, allowed: 5, denied: 0, blocked: 0 })).toBe(
      "Acts on every site without asking · 0 blocklist rules",
    );
  });
});
