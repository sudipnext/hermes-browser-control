# Errors

Agents read error text and decide what to do next, so every error follows one
shape. A failed tool call reads:

```
<What went wrong>. <What happened in the browser>. Next: <what to do>. [code]
```

For example:

```
The refs for tab 12 are stale: the page navigated since the last read_page or find (now https://example.com/cart). Nothing was clicked. Next: Call find or read_page for fresh refs, then retry with the new ref. [stale_ref]
```

## The parts

- **What went wrong** is the error's `message`: one plain sentence, lower case
  is fine (the MCP server capitalizes it and adds the full stop). Say what
  failed and why, with the ids, URLs or refs involved. Don't put the next step
  in it.
- **What happened in the browser** comes from the error's `effect`:
  - `none`: nothing was sent or the request was refused before acting. The MCP
    server words it for the tool, e.g. "Nothing was clicked." or "The tab did
    not navigate."
  - `partial`: the action started and may have done part of its work.
  - `unknown`: it may or may not have happened (a lost connection, a timeout).
- **Next** is the step the agent should take, naming the tool to call
  (`read_page`, `tabs_list`, `dialog`, ...) or saying to ask the user. When the
  right move is to stop (a blocked or denied site, Stop pressed), say "Don't
  retry".
- **[code]** is the stable code from `ErrorCodes` in
  `shared/src/protocol.ts`. Codes never change meaning; add a new one instead.

## Where each part lives

`ERROR_GUIDE` in `shared/src/protocol.ts` holds the default `next` and
`effect` for every code, so most throw sites only need a code and a message:

```ts
throw new MethodError(ErrorCodes.StaleRef, `element ${ref} is no longer in the page`);
```

Pass a hint only when this particular error needs a different next step or
effect than its code's default:

```ts
throw new MethodError(ErrorCodes.InvalidParams, "Chrome only opens data: URLs in a new tab", undefined, {
  next: "Open it with tab_create instead of navigate.",
});
```

The hint travels with the error: `MethodError` in the extension and native
host, the `next`/`effect` fields of the protocol error, `BridgeError` in the
MCP server. `formatToolError` in `mcp-server/src/errors.ts` puts the sentence
together. Read-only tools (`read_page`, `screenshot`, ...) always say
"Nothing changed in the browser."

Anything thrown that isn't a `MethodError` or `BridgeError` becomes
`internal_error` with effect `unknown`. If an agent could hit it, give it a
code instead.

## Adding a code

1. Add it to `ErrorCodes` and give it an `ERROR_GUIDE` entry (TypeScript
   requires one).
2. Throw it with a message that follows the rules above.
3. If it is common, add a case to the "representative error" test in
   `mcp-server/test/tools.test.ts`.

## Codes

| Code | Meaning |
| --- | --- |
| `invalid_params` | Bad arguments, or a target that doesn't fit (unknown ref, point off screen) |
| `invalid_request`, `method_not_found`, `message_too_large` | Protocol problems; mostly a version mismatch or an oversized request |
| `tab_not_found`, `tab_not_allowed` | The tab is gone, or isn't in the Hermes group |
| `stale_ref` | The page changed since the refs were read |
| `target_not_found`, `ambiguous_target` | A `target` ({ text, role, label... }) matches nothing, or several elements and no `nth` (the error lists up to 8 candidates with refs and container text) |
| `target_covered`, `target_not_actionable` | The target is under another element (named in the message), or is disabled, invisible or keeps moving |
| `site_blocked`, `site_denied`, `approval_timeout` | The site is on the blocklist, was denied, or wasn't approved in time |
| `sensitive_field` | A password, card or one-time-code field |
| `dialog_open` | An alert/confirm/prompt blocks the page |
| `tab_hidden` | Chrome drew no frame of the tab during a screenshot (covered window, stalled page) |
| `window_minimized` | A screenshot of a tab in a minimized window, where Chrome draws nothing |
| `page_unresponsive`, `timeout` | No answer in time; the call may have run |
| `wait_timeout` | `wait_for`'s conditions didn't hold in time; carries the url, title and visible text near the expected content |
| `script_error` | The `js` code threw or never finished |
| `js_read_only` | `js` code in read mode (the default) tried to change the page: a click, focus, DOM/attribute/value/style write, navigation, or a non-GET request. It was stopped and nothing changed (`partial` only if a navigation had already started). Use the action tools, or `mode: "write"` |
| `stopped_by_user`, `paused_by_user` | The user pressed Stop or Pause |
| `user_took_over` | The user took the tab over (Take over, Cancel on Chrome's banner, or their own input); stop and ask, it works again after Resume |
| `debugger_canceled`, `debugger_unavailable` | Chrome's debugger was canceled or can't attach |
| `untrusted_input_rejected`, `not_yet_supported_in_firefox` | Firefox can't do this step |
| `bidi_unavailable`, `bidi_failed` | Firefox trusted input (WebDriver BiDi) is off, or failed partway |
| `extension_disconnected`, `browser_not_connected`, `busy` | The browser isn't reachable, or another MCP client holds it |
| `internal_error` | Anything unexpected |
