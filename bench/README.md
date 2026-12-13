# Benchmark

Numbers for how well agents can drive the browser with the tools as they are,
so later changes can show what they improve.

- `npm run bench`: scripted agent scenarios against the fixture pages below,
  in headless Chrome for Testing (`CHROME_PATH`, same as the integration
  tests). Prints a per-step table and a per-scenario summary, and writes
  `bench/results/<YYYY-MM-DD>.json` (set `BENCH_RESULTS_NAME` to pick another
  file name).
- `npm run agent-stats`: the same kind of numbers from real agent sessions,
  read from `~/.hermes/state.db` (read-only). See [Agent stats](#agent-stats).

## Scenarios (`bench/run.ts`)

Each scenario opens its fixture in a new tab and does what an agent would have
to do with today's tools. Every MCP call is a step with its latency, success
and error code (the `[code]` suffix of an error result). Steps that exist only
because a tool is missing are marked:

- `js`: a `js` call standing in for a real tool (clicking by container,
  locating a cross-origin frame).
- `sleep`: a fixed `wait` standing in for waiting on a condition.

Whether the scenario achieved its goal is checked over a separate DevTools
connection, which isn't timed and isn't a step. A failed step doesn't fail the
run; the summary counts it.

| Scenario | Fixture | What today's tools need |
|---|---|---|
| stale-refs | spa-rerender | The list re-renders while the agent thinks (2.1 s): the old ref fails with `stale_ref`, then `read_page` again and click. |
| delayed-results | delayed-results | Click, a read that comes too early, a fixed 2 s `wait` (`sleep`), read again. |
| container-disambiguation | duplicate-buttons | `find` returns two identical "Delete" buttons with no card; click Beta's via `js`. |
| form-fill | form | `form_input` for text, select, checkbox and radio; it refuses the contenteditable (`invalid_params`), so `type` instead; submit. |
| confirm-dialog | confirm | Click opens `confirm()`; the click result reports it; `dialog` accept. |
| new-tab | new-tab | Click a `target=_blank` link; the result doesn't mention the new tab, so `tabs_list` (with `sleep` retries if it isn't there yet), `tab_select`, `get_text`. |
| never-idle | spinner | Read, click, screenshot, reload, read, click on a page whose network never goes idle. |
| iframes | iframe | Type and click by ref in the same-origin frame; the cross-origin frame has no refs: `screenshot`, locate it via `js`, click by coordinates, `type`, `key`. |

The JSON has `totals`, one entry per scenario (`achieved`, `steps`,
`failedSteps`, `jsSteps`, `waitSteps`, `fixedWaitMs`, `toolMs`, `wallMs`) and
every step. Commit a results file when it's a baseline worth comparing with.

Only Chrome runs here (the harness launches Chrome for Testing); Firefox
numbers need the Firefox harness in `test/integration/firefox.ts`.

## Fixtures (`bench/fixtures/`)

Static pages served by `startFixtureServer()` in
`test/integration/harness.ts`:

```ts
import { startFixtureServer } from "../test/integration/harness.js";
const fixtures = await startFixtureServer();
fixtures.url("form.html");   // http://127.0.0.1:<port>/form.html
fixtures.crossOrigin;        // http://localhost:<port>, the same server as another site
await fixtures.close();      // also drops open long-polls
```

Approve both origins in tests that act on the pages
(`cdp.approveSites([fixtures.origin, fixtures.crossOrigin])`). Each page keeps
what happened in `window.state`, for assertions over DevTools.

| Page | What it is | Exercises | `window.state` |
|---|---|---|---|
| `spa-rerender.html` | A list of five "Open …" buttons rebuilt from scratch every 2 s (same names, new nodes); clicking one shows "Opened X". | Refs going stale under a re-render; ref re-resolution. | `renders`, `opened` (names clicked) |
| `delayed-results.html` | "Load results" fetches `/api/results`, which answers after 1.5 s (`?delay=ms` overrides it), then lists "Result 1..3" as links. Status: Idle → Loading… → "3 results". | Waiting for content after an action instead of a fixed sleep. | `loads`, `loaded` |
| `duplicate-buttons.html` | Two cards (article, heading "Alpha project" / "Beta project") each with "Edit" and "Delete"; Delete removes the card. | Telling identical buttons apart by their container. | `deleted`, `edited` (project names) |
| `form.html` | Form "Profile": text "Full name", select "Country" (Nepal/Germany/Japan), checkbox "Send me the newsletter", radios "Plan" (Free/Pro/Team), contenteditable textbox "Bio", submit "Save profile". | Filling every kind of control, including contenteditable. | `submitted` (`{name, country, newsletter, plan, bio}`), `events` |
| `confirm.html` | "Delete account" calls `window.confirm(...)`; status becomes "Account deleted" or "Account kept". | JavaScript dialogs opened by an action. | `answers` (booleans) |
| `new-tab.html` | Link "Open the report" with `target=_blank` to `new-tab-target.html` ("Quarterly report"). | Actions that open a tab; following it. | none |
| `spinner.html` | A spinner that never stops and a long-poll loop on `/api/poll` (each request held ~25 s, then asked again), plus a "Ping" button. | Settle/wait logic that must give up after a cap on a page that's never network-idle. | `pings`, `polls` |
| `iframe.html` | A same-origin iframe and a cross-origin one (the other host name, 127.0.0.1 ↔ localhost: an out-of-process frame in Chrome), both `iframe-child.html`. | Refs and input inside frames; cross-origin frames. | `frameEvents` (`{frame: "same" \| "cross", event, email}` posted by the children) |
| `iframe-child.html` | "Email" field and "Subscribe" button; Subscribe posts the email to the parent. | Used by `iframe.html`. | `clicks` |

Server endpoints: `/api/results?delay=ms` (JSON `{results: [{id, title}]}`
after the delay, default 1500, max 30000) and `/api/poll` (204 after 25 s).

## Agent stats

```sh
npm run agent-stats                       # everything in ~/.hermes/state.db
npm run agent-stats -- --since 7d         # or --since 2026-12-01
npm run agent-stats -- --session <id>     # one session (prefix match)
npm run agent-stats -- --json             # machine-readable
```

It counts browser tool calls made directly (`mcp__chrome_control__click`,
`mcp__browser_control__click`, ...) and through the `tool_call` wrapper, and
prints the tool mix, error codes (overall and per tool; argument validation
failures count as `validation`), what `js` calls did (click-via-js, DOM read,
sleep, fetch, form-set, navigation, scroll, storage, network-inspect; one call
can be several) and the time spent in fixed waits (`wait` calls plus numeric
`setTimeout` delays inside `js`). A `tool_call` wrapper with several calls has
one combined result, so those calls aren't counted as succeeded or failed.
