import { Methods } from "@hermes-browser-control/shared";
import { describe, expect, it } from "vitest";
import { activityLabel } from "../src/activity.js";

describe("activityLabel", () => {
  it("names what the agent is doing", () => {
    expect(activityLabel(Methods.Click)).toBe("Clicking");
    expect(activityLabel(Methods.Type)).toBe("Typing");
    expect(activityLabel(Methods.Navigate)).toBe("Loading a page");
  });

  it("labels every method except ping", () => {
    for (const method of Object.values(Methods)) {
      if (method === Methods.Ping) continue;
      expect(activityLabel(method), method).not.toBe("Working");
    }
  });

  it("falls back for unknown methods and says nothing when idle", () => {
    expect(activityLabel("page.somethingNew")).toBe("Working");
    expect(activityLabel(null)).toBeNull();
    expect(activityLabel(undefined)).toBeNull();
  });
});
