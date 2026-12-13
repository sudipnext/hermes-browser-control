#!/usr/bin/env node
// Browser-tool usage by agents, from Hermes' conversation store
// (~/.hermes/state.db, opened read-only). Prints the tool mix, error codes,
// what `js` calls were used for, and how much time went to fixed waits.
//
//   node scripts/agent-stats.mjs [--since 2026-12-01] [--session <id or prefix>] [--db path] [--json]
//
// Browser calls appear in two shapes: a direct tool call whose name contains
// chrome_control / browser_control (e.g. mcp__chrome_control__click), or a
// `tool_call` wrapper whose arguments.calls[].name holds the real name. The
// result is the `tool` message with the same tool_call_id.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const BROWSER_TOOL = /(?:chrome|browser)_control__([a-z_]+)$/;

/** The short tool name ("click") of a browser tool, or undefined. */
export function browserTool(name) {
  return typeof name === "string" ? name.match(BROWSER_TOOL)?.[1] : undefined;
}

/** Browser calls in one assistant message's tool_calls JSON: [{ id, tool, args, wrapped }]. */
export function browserCalls(toolCallsJson) {
  let list;
  try {
    list = JSON.parse(toolCallsJson);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const call of list) {
    const name = call?.function?.name ?? call?.name;
    const id = call?.id ?? call?.call_id;
    const args = parseJson(call?.function?.arguments ?? call?.arguments) ?? {};
    const direct = browserTool(name);
    if (direct) {
      out.push({ id, tool: direct, args, wrapped: false });
    } else if (name === "tool_call" && Array.isArray(args.calls)) {
      args.calls.forEach((inner, index) => {
        const tool = browserTool(inner?.name);
        if (tool) out.push({ id, index, of: args.calls.length, tool, args: inner.arguments ?? {}, wrapped: true });
      });
    }
  }
  return out;
}

function parseJson(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/**
 * Classify a tool result: { ok, code }. Errors come back as {"error": "... [code]"}
 * (possibly inside an <untrusted_tool_result> wrapper); argument validation
 * failures from the tool_call wrapper have no code and count as "validation".
 */
export function classifyResult(content) {
  if (typeof content !== "string") return { ok: undefined };
  const body = content.replace(/^<untrusted_tool_result[^>]*>\n(?:.*\n)?\n?/, "").replace(/\n?<\/untrusted_tool_result>\s*$/, "");
  const parsed = parseJson(body.trim());
  let error;
  if (parsed && typeof parsed === "object" && "error" in parsed) error = String(parsed.error);
  else if (/^\s*\{\s*"error"\s*:/.test(body)) error = body;
  if (error === undefined) return { ok: true };
  if (/failed argument validation|was NOT invoked/.test(error)) return { ok: false, code: "validation" };
  // The code ends the error message; Hermes may append notes (loop warnings) after the JSON.
  const code = error.match(/\[([a-z_]+)\]\s*(?:"\s*\}|$)/m)?.[1];
  if (code) return { ok: false, code };
  if (/timed? ?out/i.test(error)) return { ok: false, code: "timeout (no code)" };
  return { ok: false, code: "(no code)" };
}

const JS_CATEGORIES = [
  ["sleep", /setTimeout\s*\(|new Promise\s*\(\s*\(?\s*\w*\s*\)?\s*=>\s*setTimeout|sleep\s*\(/],
  ["click-via-js", /\.click\s*\(|dispatchEvent\s*\(|new\s+(?:Mouse|Pointer|Keyboard)Event/],
  ["fetch", /\bfetch\s*\(|XMLHttpRequest/],
  ["form-set", /\.value\s*=[^=]|\.checked\s*=[^=]|\.selectedIndex\s*=[^=]|execCommand\s*\(|\.submit\s*\(/],
  ["navigation", /location(?:\.href)?\s*=[^=]|location\.(?:assign|replace|reload)\s*\(|history\.(?:back|forward|go)\s*\(/],
  ["scroll", /scroll(?:To|By|IntoView)\s*\(|scrollTop\s*=[^=]/],
  ["storage", /localStorage|sessionStorage|document\.cookie|indexedDB/],
  ["network-inspect", /performance\.getEntries/],
  [
    "DOM read",
    /querySelector|getElementBy|innerText|textContent|innerHTML|outerHTML|document\.(?:title|body|forms|links|images)|location\.href|getBoundingClientRect|getComputedStyle/,
  ],
];

/** What a js call's code was for (several categories can apply). */
export function jsCategories(code) {
  if (typeof code !== "string") return ["other"];
  const hits = JS_CATEGORIES.filter(([, re]) => re.test(code)).map(([name]) => name);
  return hits.length ? hits : ["other"];
}

/** Milliseconds of fixed sleeps in a js snippet (sum of numeric setTimeout delays). */
export function jsSleepMs(code) {
  if (typeof code !== "string") return 0;
  let total = 0;
  for (const m of code.matchAll(/setTimeout\s*\([^,()]*(?:\([^()]*\))?[^,()]*,\s*(\d[\d_]*)\s*\)/g)) total += Number(m[1].replace(/_/g, ""));
  return total;
}

function parseSince(value) {
  if (!value) return undefined;
  const relative = value.match(/^(\d+)([dhm])$/);
  if (relative) {
    const unit = { d: 86_400, h: 3600, m: 60 }[relative[2]];
    return Date.now() / 1000 - Number(relative[1]) * unit;
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`--since: not a date or 7d/12h/30m: ${value}`);
  return t / 1000;
}

export function collect(db, { since, session } = {}) {
  const where = ["m.role = 'assistant'", "(m.tool_calls LIKE '%chrome_control%' OR m.tool_calls LIKE '%browser_control%')"];
  const params = [];
  if (since !== undefined) {
    where.push("m.timestamp >= ?");
    params.push(since);
  }
  if (session) {
    where.push("m.session_id LIKE ?");
    params.push(`${session}%`);
  }
  const rows = db
    .prepare(`SELECT m.id, m.session_id, m.timestamp, m.tool_calls FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.timestamp`)
    .all(...params);
  const resultStmt = db.prepare("SELECT content FROM messages WHERE role = 'tool' AND session_id = ? AND tool_call_id = ? LIMIT 1");
  const calls = [];
  for (const row of rows) {
    for (const call of browserCalls(row.tool_calls)) {
      const result = call.id ? resultStmt.get(row.session_id, call.id) : undefined;
      // A wrapper with several calls has one combined result; only a lone call's result is its own.
      const own = !call.wrapped || call.of === 1;
      const verdict = result && own ? classifyResult(result.content) : { ok: undefined };
      calls.push({ session: row.session_id, timestamp: row.timestamp, ...call, ...verdict });
    }
  }
  return calls;
}

export function summarize(calls) {
  const count = (items, key) => {
    const map = new Map();
    for (const item of items) for (const k of [].concat(key(item))) map.set(k, (map.get(k) ?? 0) + 1);
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  };
  const js = calls.filter((c) => c.tool === "js");
  const waits = calls.filter((c) => c.tool === "wait");
  const waitMs = waits.reduce((n, c) => n + (Number(c.args?.ms) || 0), 0);
  const jsSleeps = js.map((c) => jsSleepMs(c.args?.code)).filter((ms) => ms > 0);
  const known = calls.filter((c) => c.ok !== undefined);
  return {
    sessions: new Set(calls.map((c) => c.session)).size,
    calls: calls.length,
    wrapped: calls.filter((c) => c.wrapped).length,
    first: calls[0]?.timestamp,
    last: calls.at(-1)?.timestamp,
    toolMix: count(calls, (c) => c.tool),
    results: { known: known.length, errors: known.filter((c) => !c.ok).length },
    errorCodes: count(
      known.filter((c) => !c.ok),
      (c) => c.code,
    ),
    errorsByTool: count(
      known.filter((c) => !c.ok),
      (c) => `${c.tool} ${c.code}`,
    ),
    js: { calls: js.length, categories: count(js, (c) => jsCategories(c.args?.code)) },
    fixedWaits: {
      waitCalls: waits.length,
      waitMs,
      jsSleepCalls: jsSleeps.length,
      jsSleepMs: jsSleeps.reduce((a, b) => a + b, 0),
      totalMs: waitMs + jsSleeps.reduce((a, b) => a + b, 0),
    },
  };
}

function pct(n, d) {
  return d ? `${((100 * n) / d).toFixed(1)}%` : "-";
}

function table(entries, total, indent = "  ") {
  const width = Math.max(4, ...entries.map(([k]) => String(k).length));
  return entries.map(([k, n]) => `${indent}${String(k).padEnd(width)}  ${String(n).padStart(5)}  ${pct(n, total).padStart(6)}`).join("\n");
}

export function render(s, { since, session } = {}) {
  const day = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") : "-");
  const lines = [];
  const scope = [since ? `since ${day(since)}` : "all time", session ? `session ${session}*` : "all sessions"].join(", ");
  lines.push(`Browser tool calls (${scope}): ${s.calls} calls in ${s.sessions} sessions, ${day(s.first)} .. ${day(s.last)}`);
  lines.push(`  ${s.wrapped} of them through the tool_call wrapper`);
  lines.push("");
  lines.push("Tool mix:");
  lines.push(table(s.toolMix, s.calls));
  lines.push("");
  lines.push(`Errors: ${s.results.errors} of ${s.results.known} calls with a result (${pct(s.results.errors, s.results.known)})`);
  if (s.errorCodes.length) lines.push(table(s.errorCodes, s.results.errors));
  if (s.errorsByTool.length) {
    lines.push("  by tool:");
    lines.push(table(s.errorsByTool, s.results.errors, "    "));
  }
  lines.push("");
  lines.push(`js usage: ${s.js.calls} calls (${pct(s.js.calls, s.calls)} of browser calls); categories overlap:`);
  lines.push(table(s.js.categories, s.js.calls));
  lines.push("");
  const f = s.fixedWaits;
  lines.push("Fixed waits:");
  lines.push(`  wait tool      ${String(f.waitCalls).padStart(5)} calls  ${(f.waitMs / 1000).toFixed(1).padStart(8)} s`);
  lines.push(`  js setTimeout  ${String(f.jsSleepCalls).padStart(5)} calls  ${(f.jsSleepMs / 1000).toFixed(1).padStart(8)} s`);
  lines.push(`  total                      ${(f.totalMs / 1000).toFixed(1).padStart(8)} s`);
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      since: { type: "string" },
      session: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(
      "usage: node scripts/agent-stats.mjs [--since <date|7d|12h>] [--session <id or prefix>] [--db <state.db>] [--json]\n",
    );
    return;
  }
  const dbPath = values.db ?? join(process.env.HERMES_HOME ?? join(homedir(), ".hermes"), "state.db");
  if (!existsSync(dbPath)) throw new Error(`no Hermes state database at ${dbPath} (pass --db)`);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const opts = { since: parseSince(values.since), session: values.session };
    const summary = summarize(collect(db, opts));
    process.stdout.write(values.json ? `${JSON.stringify(summary, null, 2)}\n` : `${render(summary, opts)}\n`);
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`agent-stats: ${err.message}\n`);
    process.exit(1);
  });
}
