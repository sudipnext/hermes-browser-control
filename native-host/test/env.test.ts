import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GECKO_ID } from "@hermes-browser-control/shared";
import { browserFromLaunch } from "../src/browser.js";
import { defaultLogPath } from "../src/log.js";

describe("environment overrides, new and old names", () => {
  it("defaultLogPath: HERMES_BROWSER_CONTROL_LOG, then HERMES_CHROME_CONTROL_LOG, then the state dir", () => {
    expect(defaultLogPath({ HERMES_BROWSER_CONTROL_LOG: "/new.log", HERMES_CHROME_CONTROL_LOG: "/old.log" })).toBe("/new.log");
    expect(defaultLogPath({ HERMES_CHROME_CONTROL_LOG: "/old.log" })).toBe("/old.log");
    expect(defaultLogPath({ XDG_STATE_HOME: "/state" })).toBe(join("/state", "hermes-browser-control", "native-host.log"));
  });

  it("browserFromLaunch: HERMES_BROWSER_CONTROL_BROWSER, then HERMES_CHROME_CONTROL_BROWSER, then the arguments", () => {
    expect(browserFromLaunch([], { HERMES_BROWSER_CONTROL_BROWSER: "firefox" })).toBe("firefox");
    expect(browserFromLaunch([], { HERMES_CHROME_CONTROL_BROWSER: "firefox" })).toBe("firefox");
    expect(browserFromLaunch(["/m.json", GECKO_ID], {})).toBe("firefox");
    expect(browserFromLaunch(["chrome-extension://x/"], {})).toBe("chrome");
  });
});
