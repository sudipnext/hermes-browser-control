// How a failed tool call reads to the agent (docs/errors.md):
//
//   <what went wrong>. <what happened in the browser>. Next: <what to do>. [code]
//
// The message comes from whoever threw; the next step and the browser effect
// come from ERROR_GUIDE[code] unless the thrower set its own.
import { ErrorCodes, errorGuide, type ErrorEffect } from "@hermes-browser-control/shared";

/** What "nothing happened" means for each tool that changes something. */
const NOTHING_HAPPENED: Record<string, string> = {
  click: "Nothing was clicked.",
  mouse_move: "The mouse was not moved.",
  drag: "Nothing was dragged.",
  scroll: "Nothing was scrolled.",
  type: "Nothing was typed.",
  key: "No keys were pressed.",
  form_input: "The field was not changed.",
  js: "Nothing changed in the page.",
  dialog: "No dialog was answered.",
  navigate: "The tab did not navigate.",
  tab_create: "No tab was opened.",
  tab_close: "No tab was closed.",
  tab_select: "The active tab did not change.",
  batch: "No step ran.",
};

/** Tools that only look: whatever went wrong, they changed nothing. */
const READ_ONLY = new Set([
  "status",
  "tabs_list",
  "screenshot",
  "read_page",
  "find",
  "get_text",
  "read_console",
  "read_network",
  "wait",
  "wait_for",
]);

export interface ToolErrorParts {
  code: string;
  message: string;
  next?: string;
  effect?: ErrorEffect;
}

/** "the thing failed" -> "The thing failed." A leading tool name (form_input) keeps its case. */
function sentence(text: string): string {
  const trimmed = text.trim().replace(/[\s;:,]+$/, "");
  if (trimmed === "") return "Something went wrong.";
  const capital = /^(?:[a-z]+_[a-z_]+|js)\b/.test(trimmed) ? trimmed : trimmed[0]!.toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

export function effectSentence(tool: string | undefined, effect: ErrorEffect): string {
  if (tool !== undefined && READ_ONLY.has(tool)) return "Nothing changed in the browser.";
  switch (effect) {
    case "none":
      return (tool !== undefined ? NOTHING_HAPPENED[tool] : undefined) ?? "Nothing changed in the browser.";
    case "partial":
      return "It may have run partway, so check the page before retrying.";
    case "unknown":
      return "It may or may not have taken effect, so check the page before retrying.";
  }
}

/** The text an agent sees for a failed call of `tool`. */
export function formatToolError(tool: string | undefined, parts: ToolErrorParts): string {
  const guide = errorGuide(parts.code);
  const effect = effectSentence(tool, parts.effect ?? guide.effect);
  const next = sentence(parts.next ?? guide.next);
  return `${sentence(parts.message)} ${effect} Next: ${next} [${parts.code}]`;
}

/** Any thrown value as ToolErrorParts; plain errors count as internal_error. */
export function toolErrorParts(err: unknown): ToolErrorParts {
  if (err && typeof err === "object" && "code" in err && /^[a-z_]+$/.test(String((err as { code: unknown }).code))) {
    const e = err as { code: string; message?: string; next?: string; effect?: ErrorEffect };
    return { code: e.code, message: e.message ?? "", next: e.next, effect: e.effect };
  }
  return { code: ErrorCodes.Internal, message: err instanceof Error ? err.message : String(err) };
}
