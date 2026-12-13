// Renders a batch result: one summary line, one line per step (ok, error or
// skipped, with the key result), then the batch's single effects report.
import type { BatchResult, BatchStepOutcome, DialogInfo } from "@hermes-browser-control/shared";
import { renderEffects } from "./effects-text.js";
import { formatToolError } from "./errors.js";

const quote = (s: string) => JSON.stringify(s);

/** "steps 4-6" / "step 4" */
function stepRange(from: number, to: number): string {
  return from === to ? `step ${from}` : `steps ${from}-${to}`;
}

function dialogText(d: DialogInfo): string {
  return `a JavaScript ${d.type} ${quote(d.message)}${d.answered ? ` (Firefox answered it at once: ${d.answered})` : ""}`;
}

type Obj = Record<string, unknown>;
const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/** The key result of a successful step, e.g. `e5 textbox "Email", value "a@b.c"`. */
export function stepSummary(tool: string, result: unknown): string {
  const r = (result && typeof result === "object" ? result : {}) as Obj;
  const parts: string[] = [];
  if (tool === "navigate" || tool === "tab_select") {
    const tab = (r.tab && typeof r.tab === "object" ? r.tab : r) as Obj;
    if (tool === "tab_select" && typeof tab.id === "number") parts.push(`tab ${tab.id}`);
    if (str(tab.url)) parts.push(String(tab.url));
    if (str(tab.title)) parts.push(quote(String(tab.title)));
    if (r.loaded === false) parts.push("still loading");
  } else if (tool === "wait_for") {
    const matched = Array.isArray(r.matched) ? (r.matched as unknown[]).filter(str) : [];
    if (matched.length) parts.push(`matched ${matched.join(", ")}`);
    if (typeof r.elapsedMs === "number") parts.push(`after ${r.elapsedMs} ms`);
  } else {
    let el = "";
    if (str(r.ref)) el = String(r.ref);
    if (str(r.role)) el += `${el ? " " : ""}${r.role}`;
    if (str(r.name)) el += `${el ? " " : ""}${quote(String(r.name))}`;
    if (!el && typeof r.x === "number" && typeof r.y === "number") el = `at (${Math.round(r.x)}, ${Math.round(r.y)})`;
    if (el) parts.push(el);
    if (Array.isArray(r.value)) parts.push(`value ${(r.value as unknown[]).map((v) => quote(String(v))).join(", ")}`);
    else if (typeof r.value === "string") parts.push(`value ${quote(r.value)}`);
    if (typeof r.checked === "boolean") parts.push(r.checked ? "checked" : "unchecked");
  }
  if (r.settled && typeof r.settled === "object") {
    const s = r.settled as { reason?: unknown; waitedMs?: unknown };
    if (str(s.reason)) parts.push(`settled ${s.reason} after ${Number(s.waitedMs) || 0} ms`);
  }
  if (str(r.reResolved)) parts.push(String(r.reResolved));
  if (str(r.note) && !r.dialog) parts.push(String(r.note));
  return parts.join(", ");
}

function stepLine(o: BatchStepOutcome): string {
  const head = `${o.step}. ${o.tool}`;
  if (o.status === "skipped") return `${head}: skipped`;
  if (o.status === "error") {
    const e = o.error ?? { code: "internal_error", message: "the step failed" };
    return `${head}: error. ${formatToolError(o.tool, e)}`;
  }
  const summary = stepSummary(o.tool, o.result);
  const dialog = o.dialog ? `; opened ${dialogText(o.dialog)}` : "";
  return `${head}: ok${summary ? `, ${summary}` : ""}${dialog}`;
}

/** The summary line: what ran, why the batch stopped, what to do about it. */
export function batchHeadline(r: BatchResult): string {
  const where = `Batch on tab ${r.tabId}`;
  const s = r.stopped;
  if (!s) return `${where}: all ${r.total} steps ran.`;
  const skipped = s.step < r.total ? `; ${stepRange(s.step + 1, r.total)} skipped` : "";
  switch (s.reason) {
    case "error":
      return (
        `${where}: step ${s.step} of ${r.total} failed${skipped}. ` +
        (s.step > 1 ? `${stepRange(1, s.step - 1)} took effect. ` : "Nothing before it ran. ") +
        `Fix that step (see its error), then continue from step ${s.step} without repeating the earlier ones.`
      );
    case "dialog": {
      const opened = `${where}: stopped after step ${s.step} of ${r.total}: it opened ${s.dialog ? dialogText(s.dialog) : "a JavaScript dialog"}${skipped}.`;
      if (s.dialog?.answered) {
        return (
          `${opened} The page isn't blocked. If that answer is wrong, set the right one with the dialog tool and redo ` +
          `step ${s.step}; otherwise continue from step ${s.step + 1}.`
        );
      }
      return `${opened} Handle it with the dialog tool, then continue from step ${s.step + 1}.`;
    }
    case "navigation":
      return (
        `${where}: stopped after step ${s.step} of ${r.total}: the tab navigated${s.from && s.to ? ` from ${s.from} to ${s.to}` : ""}` +
        `${skipped} (they were meant for the page before). Check the new page before continuing; pass ` +
        "stopOnNavigation: false when a step is expected to navigate."
      );
  }
}

/** The batch result as text blocks: steps, then the effects report. */
export function renderBatch(r: BatchResult): { text: string; effects: string; failed: boolean } {
  const lines = [batchHeadline(r), ...r.steps.map(stepLine)];
  return { text: lines.join("\n"), effects: renderEffects(r.effects), failed: r.stopped?.reason === "error" };
}
