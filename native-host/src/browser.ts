import { GECKO_ID, envSetting, type BrowserName } from "@hermes-browser-control/shared";

/**
 * Which browser started the host, from its arguments. Chrome passes the
 * caller's origin (`chrome-extension://<id>/`); Firefox passes the path of the
 * host manifest and then the add-on ID. HERMES_BROWSER_CONTROL_BROWSER (or
 * the older HERMES_CHROME_CONTROL_BROWSER) overrides both (tests). Chrome when nothing matches: hosts before 0.2.0
 * only ran under Chrome-family browsers.
 */
export function browserFromLaunch(args: readonly string[], env: NodeJS.ProcessEnv = process.env): BrowserName {
  const forced = envSetting(env, "BROWSER");
  if (forced === "chrome" || forced === "firefox") return forced;
  if (args.includes(GECKO_ID)) return "firefox";
  return "chrome";
}
