// Text the toolbar popup shows, kept apart from the DOM so it can be tested.
import { BROWSER_LABELS, type BrowserName, type ControlStatus } from "@hermes-browser-control/shared";

export type ConnectionState = "connected" | "paused" | "disconnected";

export interface ConnectionText {
  state: ConnectionState;
  /** The short status: "Connected", "Paused" or "Disconnected". */
  status: string;
  /** One sentence on what that means for this browser. */
  detail: string;
}

export function connectionText(status: Pick<ControlStatus, "connected" | "paused" | "pending" | "browser">): ConnectionText {
  const browser = BROWSER_LABELS[status.browser as BrowserName] ?? "This browser";
  if (!status.connected) {
    return {
      state: "disconnected",
      status: "Disconnected",
      detail: `${browser} isn't connected to Hermes. Run hermes-browser-control doctor in a terminal to see why.`,
    };
  }
  if (status.paused) {
    return {
      state: "paused",
      status: "Paused",
      detail: `${browser} is connected; Hermes's requests wait until you resume.`,
    };
  }
  const working = status.pending > 0 ? (status.pending === 1 ? " Hermes is working on a request." : ` Hermes is working on ${status.pending} requests.`) : "";
  return { state: "connected", status: "Connected", detail: `${browser} is connected to Hermes.${working}` };
}

export interface SitePolicy {
  allowAllSites: boolean;
  /** Origins allowed always or until Stop. */
  allowed: number;
  /** Origins denied until Stop. */
  denied: number;
  /** Rules in the blocklist. */
  blocked: number;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line on what Hermes may do where: "Asks before acting on a new site · 2 allowed · 14 blocklist rules". */
export function sitePolicySummary(policy: SitePolicy): string {
  const parts = [policy.allowAllSites ? "Acts on every site without asking" : "Asks before acting on a new site"];
  if (!policy.allowAllSites) {
    if (policy.allowed > 0) parts.push(`${policy.allowed} allowed`);
    if (policy.denied > 0) parts.push(`${policy.denied} denied`);
  }
  parts.push(count(policy.blocked, "blocklist rule", "blocklist rules"));
  return parts.join(" · ");
}
