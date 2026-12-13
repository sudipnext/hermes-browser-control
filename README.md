<img src="extension/icons/icon-128.png" width="96" height="96" alt="">

# Hermes Browser Control

Lets the [Hermes](https://hermes-agent.nousresearch.com) agent use your real,
signed-in Chrome or Firefox: open and switch tabs, read pages, click, type, scroll,
fill in forms and take screenshots, in the browser you already use, with your
logins, cookies and extensions.

- **How it works.** Everything stays on your computer. A browser extension talks to
  a native messaging host, which talks to an MCP server that Hermes starts, over a
  unix socket only your user can open. There is no cloud relay, no account and no
  open network port.
- **Where it acts.** Only in tabs in a tab group named "Hermes"; your other tabs are
  invisible to it. The first action on each new site asks you (allow once, always,
  or deny), and a block list keeps it off banking, payment, password manager and
  browser pages by default.
- **What you see.** A controlled tab shows the agent's cursor moving to each click, a
  glow while it works, and a control bar that says what the agent is doing, with Take
  over (pause) and Stop. You can stop it, or take over the tab, at any time.
- **Who it's for.** Hermes users who want the agent to do things on sites they are
  already signed in to, while watching it and keeping the final say.
- **How it differs from headless automation.** Tools like Playwright or Puppeteer
  usually start a fresh browser with an empty profile, so the agent has to log in
  (or can't, behind 2FA and bot checks). Here the agent works in your own profile,
  visibly, and you can step in.

Supports Chrome (and Chromium, Brave, Edge) and Firefox 139+, on Linux and macOS.
Built from public browser extension APIs. The design takes ideas from how Claude in
Chrome and the Codex browser extension behave from the outside; it contains no code
from either.

This project was called **hermes-chrome-control** before it supported Firefox. The
installer migrates an older install (see [Update](#update)); the GitHub repository
keeps its old name for now.

## Install (2 minutes)

Needs Linux or macOS, Google Chrome (or Chromium, Brave, Microsoft Edge), and Node.js
20 or newer: `node` on your PATH, or the one Hermes bundles in `~/.hermes/tools/`.
Windows isn't supported yet.

**1. Run the installer.**

```sh
curl -fsSL https://github.com/sudipnext/hermes-browser-control/releases/latest/download/install.sh | bash
```

It downloads the latest release, checks it against the release's `SHA256SUMS`, and:

- unpacks it into `~/.local/share/hermes-browser-control/<version>` (with a `current`
  symlink), and the extension into `~/.local/share/hermes-browser-control/extension`;
- registers the native messaging host with every Chrome, Chromium, Brave and Edge it
  finds, through a small launcher that pins the `node` it found;
- registers the MCP server with Hermes (`hermes mcp add browser-control ...`), or prints
  the `config.yaml` snippet if `hermes` isn't on your PATH;
- links `~/.local/bin/hermes-browser-control` (for `doctor`), prints the Chrome steps
  below, and opens `chrome://extensions`;
- with Firefox, registers the host for it too and opens the signed add-on, so Firefox
  asks "Add Browser Control for Hermes Agent?" (see [Install in Firefox](#install-in-firefox-1-click)).

Running it again is safe. Options go after `bash -s --`, e.g.
`curl -fsSL .../install.sh | bash -s -- --version v0.3.0 --yes`:

| Option | |
| --- | --- |
| `--version vX.Y.Z` | install that release instead of the latest |
| `--no-hermes` | don't touch Hermes; print the config snippet instead |
| `--no-open` | don't open `chrome://extensions` or the Firefox add-on |
| `--yes` | don't ask before installing |
| `--tarball FILE` | install a release tarball you already have (`npm run release` builds one) |

`NODE=/path/to/node` picks the node to pin. Running `install.sh` from an unpacked release
tarball installs those files instead of downloading.

**2. Load the extension in Chrome (3 clicks).**

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (switch at the top right).
3. Click **Load unpacked** and choose `~/.local/share/hermes-browser-control/extension`
   (the installer prints the full path; in the folder picker press Ctrl+L, or
   Cmd+Shift+G on macOS, and paste it).

The card "Hermes Browser Control" must show the ID `dempbkmlkdjninmhjbdmbjpclfegjkaf`.

Why Developer mode: the extension isn't on the Chrome Web Store yet, and Chrome only
installs extensions from outside the store as an unpacked folder in Developer mode.
Developer mode lets you load extensions from a folder on your disk; it changes nothing
else in Chrome. Chrome may remind you about developer-mode extensions at startup;
that's expected.

While Hermes is working in a tab, Chrome shows a **"Hermes Browser Control started
debugging this browser"** banner. That's Chrome telling you an extension is using the
debugger API, which is how this one clicks and takes screenshots. Clicking **Cancel**
on it detaches Hermes from the tab (see Troubleshooting).

## Try it

Start a new Hermes session (or run `/reload mcp` in an open one) and ask:

> Open presenton.ai in Chrome and take a screenshot.

Hermes opens a tab in a "Hermes" tab group, loads the page, and gets back the
screenshot. The first time it clicks or types on a site, a prompt in the page asks you
to allow it (see [Using it](#using-it)).

## Update

Run the install command again. It prints "Updated X -> Y": click the reload icon on the
Hermes Browser Control card in `chrome://extensions` (or restart Chrome). The extension
folder stays the same, so there's nothing to load again. Until you reload, `doctor`
warns that the connected extension is older than the installed files. Firefox updates
the signed add-on by itself from the latest release (about:addons → gear menu → *Check
for Updates* does it now). `--version vX.Y.Z` installs a specific release, including an
older one.

**From hermes-chrome-control (0.2.x and older).** The same command migrates it: after
installing into `~/.local/share/hermes-browser-control`, it points the old host
manifests (`com.sudipnext.hermes_chrome_control.json`) at the new host, so the old
host name keeps working for add-ons that haven't updated or been reloaded yet. It
removes the old log directory and the
old install directory, which becomes a link to the new one so Chrome keeps loading the
unpacked extension from where you loaded it. The Hermes entry `chrome-control` is
replaced by `browser-control`, so the tools are now named `mcp_browser_control_<tool>`.
`hermes-chrome-control` stays as an alias of the `hermes-browser-control` command, and
the `HERMES_CHROME_CONTROL_*` environment variables still work. Reload the extension in
Chrome and let the Firefox add-on update by itself; until then they keep connecting
under the old name.

## Uninstall

```sh
curl -fsSL https://github.com/sudipnext/hermes-browser-control/releases/latest/download/uninstall.sh | bash
```

(or `~/.local/share/hermes-browser-control/current/uninstall.sh`). It removes the host
manifests from every browser, the install directory, the `hermes-browser-control` link,
and the Hermes MCP entry (`hermes mcp remove browser-control`; `--no-hermes` skips that).
Then remove the extension in `chrome://extensions` → Hermes Browser Control → **Remove**.
The host log in `~/.local/state/hermes-browser-control/` is left for you to delete.

## Troubleshooting

Start with the doctor:

```sh
hermes-browser-control doctor
```

It checks node, the host manifest for each browser, whether the native host's socket
answers, whether the extension is connected, and the Hermes MCP entry, and prints a fix
for each failure:

```
✓ node: v22.12.0 (/usr/bin/node)
✓ host manifest (Google Chrome): ~/.config/google-chrome/NativeMessagingHosts/com.sudipnext.hermes_browser_control.json
✗ socket: nothing listening on /run/user/1000/hermes-browser-control-chrome.sock
    fix: open Chrome and check chrome://extensions: Hermes Browser Control must be loaded and enabled ...
```

- **"The Chrome extension is not connected"** from every tool, or the toolbar badge shows
  **off**. Open the extension's service worker console (`chrome://extensions` → Hermes
  Browser Control → *service worker*) and look for `native host disconnected`:
  - *Specified native messaging host not found*: the host manifest isn't where this
    browser looks. Re-run the installer (start the browser once first, so its profile
    directory exists). Snap and Flatpak browsers use their own config directories and
    aren't covered.
  - *Native host has exited*: the launcher failed; check
    `~/.local/state/hermes-browser-control/native-host.log`, and re-run the installer if
    you removed or upgraded the node it pinned.
  - Then reload the extension or restart Chrome.
- **ID mismatch** (*Access to the specified native messaging host is forbidden*, or the
  extension card shows an ID other than `dempbkmlkdjninmhjbdmbjpclfegjkaf`). The host
  manifest only allows that ID. Load unpacked from
  `~/.local/share/hermes-browser-control/extension` (whose `manifest.json` carries the
  `key`) and remove any other copy of the extension.
- **Clicked Cancel on Chrome's debugging banner.** That detaches Hermes; the agent's next
  call on that tab fails with `debugger_canceled` and asks you before retrying. The call
  after that reattaches (the banner shows again).
- **`hermes mcp test browser-control` fails to connect.** Re-run the installer; the
  doctor's *hermes mcp* line shows the exact `hermes mcp add` command.
- **A tool returns `page_unresponsive`.** The page's renderer doesn't answer: either a
  navigation never committed (the extension already tried stopping it), or a script is
  stuck. Reload the tab or navigate elsewhere.
- **The browser window jumps to the front.** That's on purpose: Chrome draws nothing
  for a window covered by another one (screenshots time out, clicks take ~5 s each), so
  when Hermes needs to see or act on a tab Chrome isn't drawing, it brings the window
  to the front (and, for input, makes the tab active). The tool result then says
  `focusedWindow: true`. A window you can see, even unfocused, is left alone.
- **`screenshot` returns `not_drawing`.** Chrome still drew nothing after Hermes asked
  to bring the window to the front (some window managers refuse to raise windows).
  Show the browser window yourself and try again. Input still works meanwhile, slowly;
  its result carries a note saying so.
- **`screenshot` returns `tab_hidden`.** Chrome drew no frame of the tab in about 6 s.
  Background tabs normally work (Chrome is asked to draw them without switching tabs),
  so this points at a stalled page. Try again, then bring the window to the front.
- **`screenshot` returns `window_minimized`.** Chrome draws nothing in a minimized
  window, and the window stayed minimized after Hermes tried to restore it. Restore it;
  `read_page` and `get_text` work meanwhile.

## Architecture

```
Hermes ⇄ stdio MCP ⇄ mcp-server ⇄ unix socket (0600) ⇄ native-host ⇄ native messaging ⇄ extension (MV3) ⇄ chrome.debugger ⇄ tabs
```

| Part | Dir | Role |
|---|---|---|
| Extension (Manifest V3) | `extension/` | Attaches `chrome.debugger` to tabs in the "Hermes" tab group, dispatches input and screenshots over CDP, draws the pointer and the control bar |
| Native messaging host | `native-host/` | Started by Chrome; relays messages between the extension and a unix socket under `$XDG_RUNTIME_DIR` |
| MCP server | `mcp-server/` | Started by Hermes over stdio; exposes the browser tools and talks to the native host over the socket |
| Installers | `install.sh`, `uninstall.sh` | Install a GitHub release: native host manifests, launchers, Hermes MCP entry; `hermes-browser-control doctor` checks it |
| Release | `scripts/release.mjs` | `npm run release`: the release tarball, the extension zip and `SHA256SUMS` in `dist-release/` |

Why native messaging and not a localhost WebSocket: Chrome lets only the extension
IDs listed in the host manifest talk to the host, so there is no open port and no
pairing token.

Each browser has its own socket, `hermes-browser-control-chrome.sock` and
`hermes-browser-control-firefox.sock`, in `$XDG_RUNTIME_DIR`. The native host learns which
browser started it from its arguments (Firefox passes the add-on ID, Chrome the
extension origin). Each host also answers on its name from before the rename,
`hermes-chrome-control-<browser>.sock`, and the Chrome host on the 0.1.3 name
`hermes-chrome-control.sock`, so an older MCP server still finds it; the MCP server
falls back to those names to reach an older host. Chrome starts the
host with that variable set, but an MCP client may start the server without it
(the MCP SDK's stdio transport passes only `HOME`, `PATH`, `SHELL`, `TERM`, `USER` and
`LOGNAME` by default), so both sides fall back to `/run/user/<uid>` when it is a
directory owned by you that only you can write to, and only then to a private
`/tmp/hermes-browser-control-<uid>/`. `HERMES_BROWSER_CONTROL_SOCKET_CHROME` and
`HERMES_BROWSER_CONTROL_SOCKET_FIREFOX` override the paths for both sides
(`HERMES_BROWSER_CONTROL_SOCKET` still names the Chrome socket). Every
`HERMES_BROWSER_CONTROL_*` variable is still read under its name from before the
rename, `HERMES_CHROME_CONTROL_*`, when the new one isn't set.

Shared message shapes (`shared/`): request `{id, method, params}`, response
`{id, result}` or `{id, error: {code, message}}`, event `{event, data}`. Between the
extension and the host they travel as native messaging frames (4-byte little-endian
length + UTF-8 JSON, at most 1 MB host → extension); on the socket, as
newline-delimited JSON. The host serves one socket client at a time and maps
request ids so responses reach the client that asked.

## Using it

- **The Hermes tab group.** The agent only sees and controls tabs in a tab group named
  "Hermes". `tab_create` opens one there (creating the group if needed); your other tabs
  are invisible to it. Drag a tab out of the group to take it back.
- **What you see.** A controlled tab shows the agent's pointer, a glow while a request
  runs, and a control bar at the bottom that says what the agent is doing ("Clicking",
  "Typing"), with Take over (pause) and Stop. The pointer travels to each point before
  the input lands there: a short curved move, longer for farther targets (120-400 ms),
  instant in a tab you can't see or with reduced motion turned on. The overlay never
  takes the page's input and isn't in the agent's screenshots. Light and dark follow
  your system. Chrome also shows its own "Hermes Browser Control started debugging this
  browser" banner while attached.
- **Approval prompts.** Reading a page needs no approval. The first action (click, type,
  scroll, `js`, ...) on a new site shows a prompt in the control bar and the toolbar
  popup: **Allow once** (until Stop or the browser closes), **Always allow this site**, or
  **Deny**. The agent's call waits up to 60 s for your answer. Approved sites are listed
  in the popup with Revoke.
- **Stop and Pause.** **Stop** (control bar, or the popup's Stop all) cancels everything
  the agent is doing, detaches from all tabs, and tells the agent you stopped it.
  **Pause** (Take over on the control bar) holds the agent's next calls until you press Resume (after 25 s they fail with
  `paused_by_user`, so the agent knows to wait).
- **Blocklist and sensitive fields.** Browser pages, the Web Store, account security,
  password managers, payment, banking and crypto sites are blocked by default (edit the
  list in the popup). The agent can't type into password, one-time-code or card fields; it
  asks you to fill those.

### Allow all sites

If you'd rather not answer a prompt for every new site, turn on **Allow all sites —
Hermes acts without asking** at the top of the toolbar popup. Turning it on asks you to
confirm; it is off by default.

- **What it skips:** the site approval prompt, on every site. Actions run right away
  instead of waiting up to 60 s, a prompt already waiting goes ahead, and a *Deny* from
  this session doesn't apply while it is on.
- **What stays enforced:** the blocklist (blocked pages still can't be opened, read or
  acted on), the password / card / one-time-code field guard, the "Hermes" tab group
  limit, Stop and Pause, and the control bar and pointer.
- **How you can tell:** the control bar reads "Hermes is controlling this tab · All
  sites allowed", the toolbar badge shows a red `all` and the icon gets a green dot, and
  the popup's Sites list notes that the setting overrides it. The agent sees
  `allowAllSites: true` in `status`.
- **Turning it off:** flip the switch again (no confirm step). Prompts come back at once;
  your *Always allow* sites stay approved.

Only you can change it: it is stored in the extension's own storage, which the agent has
no method to write and the page-world `js` tool can't reach.

## Tool reference

Hermes names the tools `mcp_browser_control_<tool>` (`mcp_browser_control_screenshot`,
...; `mcp_chrome_control_<tool>` before the rename). The MCP server connects to the socket on the first tool call and reconnects after
Chrome restarts; the `status` tool reports whether the extension answers.

Coordinates (`x`, `y`, ...) are pixels of the tab's latest screenshot; `ref` is an
element ref like `e12` from `read_page` or `find`; `target` describes an element instead,
`{ text?, role?, name?, label?, placeholder?, selector?, within?, nth?, exact? }` (every given
field must match; text matches exactly, then ignoring case, then as a substring unless
`exact`). Several matches and no `nth` do nothing and fail with `[ambiguous_target]`, listing
up to 8 candidates with refs and container text. Before acting, a target is scrolled into
view and must be visible, enabled, still (same box over two animation frames) and not
covered (`[target_covered]` names the element on top). Results name what was acted on:
`ref`, `role`, `name` and the point. `tabId` defaults to the active Hermes tab.

| Tool | Arguments | What it does |
| --- | --- | --- |
| `status` | | Whether the extension is connected; its version, the socket path, and `allowAllSites` (whether the user turned on *Allow all sites*, so no approval prompt will appear) |
| `tabs_list` | | Tabs in the "Hermes" group: id, url, title, active |
| `tab_create` | `url?`, `timeoutMs?`, `keep?`, `task?` | Open a tab in the "Hermes" group (creating the group), optionally at a URL, and wait for it to load. `keep` leaves it open at `tabs_finish`; `task` labels the group ("Hermes · Filing expense report") and the control bar |
| `tab_close` | `tabId` | Close a Hermes tab |
| `tabs_finish` | `keep?` (tab ids) | Task done: close the tabs the agent opened, except kept ones; tabs the user moved into the group stay. Returns `closed`, `kept`, `notOwned` |
| `request_user` | `reason`, `timeoutSec?` (default 300, max 900), `tabId?` | Show `reason` in the tab's control bar with Done and Cancel and wait; returns `done`, `cancelled`, `timeout`, or `waiting` after 45 s |
| `wait_user` | `tabId?` | Keep waiting for a `request_user` answer (45 s per call) |
| `tab_select` | `tabId` | Make a Hermes tab the active one |
| `navigate` | `url?` or `action?` (`back` / `forward` / `reload`), `tabId?`, `timeoutMs?` | Load a URL or move through history; waits for the load (returns `loaded: false` on timeout) |
| `screenshot` | `tabId?`, `format?` (`jpeg` / `png`), `quality?`, `region?`, `labels?` | Viewport image (background tabs too, without switching to them), long side <= 1568 px and <= 1.15 megapixels, plus width, height, scale, CSS viewport and devicePixelRatio; `region` returns a zoomed crop. `labels: true` draws numbered boxes over up to 60 interactive elements in view onto the image (never into the page) and lists them, e.g. `[3] ref=e41 button "Save" (container: Billing)`; click, type and the other ref tools take that ref |
| `click` | `x?`, `y?`, `ref?` or `target?`, `button?`, `clickCount?`, `modifiers?`, `tabId?` | Click (left/right/middle, double/triple, with modifiers) |
| `mouse_move` | `x?`, `y?`, `ref?` or `target?`, `tabId?` | Move the mouse (hover) |
| `drag` | `fromX?`, `fromY?`, `fromRef?` or `fromTarget?`; `toX?`, `toY?`, `toRef?` or `toTarget?`; `steps?`, `tabId?` | Press, move, release |
| `scroll` | `x?`, `y?`, `ref?` or `target?`, `deltaX?`, `deltaY?`, `tabId?` | Mouse-wheel scroll of whatever is under the point (`deltaY > 0` scrolls down); with a ref or target and no delta, scroll it into view |
| `type` | `text`, `ref?` or `target?`, `tabId?` | Insert text, clicking `ref` / `target` first if given |
| `key` | `keys`, `tabId?` | Press combos like `Enter`, `ctrl+a`, `shift+Tab` (space-separated for several) |
| `read_page` | `filter?` (`all` / `interactive`), `ref?`, `viewport_only?`, `max_chars?`, `tabId?` | Accessibility tree as compact text, one node per line with role, name, value, state; controls and landmarks carry refs. `ref` limits it to one subtree; the header shows size against the caps |
| `find` | `query?`, `role?`, `limit?`, `tabId?` | Ranked search by words and/or role, no `read_page` needed; each match has ref, role, name, `inViewport` and the `container` text that tells duplicates apart |
| `get_text` | `max_chars?`, `tabId?` | Readable text of the page (main/article region when present) |
| `form_input` | `ref` or `target`, `value`, `tabId?` | Set a select, checkbox, radio, input, textarea or contenteditable editor, firing input/change events |
| `js` | `code`, `mode?` (`read` default, or `write`), `timeoutMs?`, `max_chars?`, `tabId?` | Last resort for reading computed data: run JavaScript (promises and top-level await) and return the value as JSON. Read mode refuses page changes (clicks, focus, DOM/attribute/value/style writes, navigation, non-GET requests) with `js_read_only`; `write` runs in the page with no limits and hints at the dedicated tools when the code clicked or typed |
| `dialog` | `action` (`accept` / `dismiss`), `text?`, `tabId?` | Answer the open `alert` / `confirm` / `prompt` |
| `read_console` | `pattern?`, `level?`, `limit?`, `clear?`, `tabId?` | Console messages, uncaught exceptions and browser messages, with time, level and source (Chrome) |
| `read_network` | `urlPattern?`, `method?`, `status?`, `resourceType?`, `limit?`, `clear?`, `bodyFor?`, `tabId?` | Requests with status, type, duration and size; `bodyFor` returns one request's headers and bodies (Chrome) |
| `wait` | `ms` | Sleep up to 10 s |
| `batch` | `steps` (up to 20 `{ tool, args }` of `click`, `type`, `key`, `mouse_move`, `scroll`, `form_input`, `navigate`, `wait_for`, `tab_select`), `tabId?`, `stopOnNavigation?` (default true), `report?` | Run known steps in one call. All are checked first (args, tabs, blocklist, site approval) and nothing runs if one fails. Stops at the first error, a JS dialog, or a URL change by a step other than `navigate`; returns one line per step and one effects report for the whole batch |

Errors come back as tool errors ending in a code in brackets, e.g. `[stale_ref]`,
`[approval_denied]`, `[stopped_by_user]`, `[page_unresponsive]`.

## How it works

Tab tools refuse tabs outside the "Hermes" group (`tab_not_allowed`), and URLs other
than http, https, file and data (data only through `tab_create`, because
`chrome.tabs.update` ignores it).

Input and screenshots go through `chrome.debugger` (CDP 1.3), attached to a tab on
first use and detached when it leaves the group. Coordinates are pixels of the tab's
latest full screenshot; the extension maps them to CSS pixels (devicePixelRatio and
downscale). If the user clicks Cancel on Chrome's debugging banner, the next call
fails with `debugger_canceled` rather than silently reattaching.

Screenshots never resize or activate the tab: the extension captures the viewport as
Chrome draws it (no CDP `clip`, which would make Chrome resize the page's view during
the capture) and crops and downscales it itself. The only size change you'll see is
Chrome's own "started debugging this browser" bar, shown while the debugger is
attached (Cancel detaches). A background tab is captured where it is, without
switching tabs.

Before a screenshot or any input (click, type, key, mouse_move, scroll, drag) the
extension checks that Chrome draws the tab: one `requestAnimationFrame` in the page,
given 150 ms (a positive answer is trusted for 1 s). A window covered by another one
gets no frames although the page still reports itself visible and focused, so if no
frame comes, the extension brings the window to the front with `chrome.windows.update`
(restoring it if minimized; for input it also makes the tab active) and probes again
for up to 1.5 s. The result then carries `focusedWindow: true`. If it still doesn't
draw, a screenshot fails at once with `not_drawing` and input goes ahead with a note.
Reading tools (`read_page`, `get_text`, `find`, `js`) never do this.

`read_page` builds its tree from `Accessibility.getFullAXTree` for the main frame and
every same-process iframe (cross-origin iframes are marked "not expanded"), measures
interactive nodes with `DOM.getBoxModel` to drop hidden and zero-size ones, and
gives refs from a per-tab registry keyed by `backendNodeId` (Firefox: the page
agent's element ids), so an element keeps its ref across `read_page` and `find`
calls. Acting on a ref scrolls the element into view
(`DOM.scrollIntoViewIfNeeded`) and sends the same mouse events as coordinates, at
the centre of its box. Refs belong to the document they were read from (the main
frame's loader id): after a navigation they fail with `stale_ref`. If the page
re-rendered the element, the ref is matched to its replacement by role, name,
landmark, container text and position among identical twins; only a unique match
is used, and the result's `reResolved` says so. Otherwise it fails with
`stale_ref`.

`read_console` and `read_network` read per-tab ring buffers (the last 1000 console
messages, the last 500 requests) that the extension fills from CDP events (`Network`
and `Log` from the moment the debugger attaches; `Runtime`, which pages can detect,
from the first `read_console`, when Chrome replays what the page logged before).
Requests made before the attach are missing; the first `read_network` result says so
and suggests a reload. The buffers are cleared when the tab's top frame goes to
another origin, and when the debugger detaches. `Authorization`, `Cookie`,
`Set-Cookie` and similar headers, credentials in URLs, and token-like query, form and
JSON fields (`token`, `password`, `api_key`, `signature`, ...) are replaced with
`[redacted]`. Response bodies are fetched only for `bodyFor`
(`Network.getResponseBody`), text cut at 20,000 characters, binary omitted.

## Development

```sh
npm run build       # esbuild → extension/dist, native-host/dist, mcp-server/dist
npm run typecheck
npm test            # build, unit tests, and the Chrome integration tests
npm run test:unit   # unit tests only
npm run e2e         # opt-in: the agent flow on https://presenton.ai (needs network)
npm run release     # build, then package dist-release/ (tarball, extension zip, installers, SHA256SUMS)
npm run icons       # re-render extension/icons/*.png from the SVGs (headless Chrome + ImageMagick 7)
```

**Publishing on addons.mozilla.org.** `release.yml` signs the self-hosted Firefox
add-on (unlisted, with `update_url`) as version x.y.z for every release. AMO version
numbers are unique across channels, so the AMO listing gets x.y.z.N (v0.2.2 is listed
as 0.2.2.1), through a separate, manual workflow: after the release is out, run

```sh
gh workflow run amo-submit.yml --ref vX.Y.Z    # then: gh run watch
# a resubmission of the same release (e.g. after a rejection) takes the next revision:
gh workflow run amo-submit.yml --ref vX.Y.Z -f revision=2
```

It builds the listed variant (`npm run build:amo` → `extension/dist/firefox-amo/`: no
`update_url`, which AMO rejects, no source maps, and version x.y.z.N with N from
`AMO_LISTED_REVISION`, default 1), lints it (`npm run lint:amo`),
uploads it on the listed channel with a `git archive` source zip and
`docs/amo/reviewer-notes.md` as reviewer notes (AMO caps them at 3000 characters, so the
full guide is `docs/amo/reviewer-guide.md`, shipped in the source zip), and sets the listing from
`docs/amo/listing.md`, `docs/amo/privacy-policy.md`, `docs/amo/screenshots/` and the icon
`extension/icons/icon-128.png`
(`scripts/amo-submit.mjs`; `npm run amo:submit -- --dry-run` shows what it would send).
The version then waits for Mozilla's review; the job summary has its status, and lists any
field AMO refused for you to fill in on the developer hub. Edit the listing in
`docs/amo/`, not on the hub: the next submission overwrites it. `npm run amo:screenshots`
re-takes the screenshots in a throwaway headless Firefox (needs network).

**Icons.** `extension/icons/icon.svg` (32 px and up) and `icon-16.svg` (a simplified
16 px drawing) are the sources; the rendered PNGs are committed, so the build only copies
them. Besides the manifest icons, `npm run icons` writes the toolbar's state variants:
`off-*` (grey, disconnected) and `all-*` (green dot, *Allow all sites* on).
`npm run icons -- --sheet` also writes a contact sheet to `e2e/artifacts/icons-sheet.png`.

**Install from a checkout.** Either install your own release build the same way users
do:

```sh
npm install && npm run release
./install.sh --tarball dist-release/hermes-browser-control-0.3.0.tar.gz
```

or point Chrome and Hermes straight at the checkout's `dist/` folders with
`scripts/install.sh` (builds, writes the host manifest and a launcher into the Chrome and
Chromium profiles, and prints a Hermes config snippet for `mcp-server/dist/main.js`; it
never edits Hermes's config). Its options: `--no-build`, `--user-data-dir DIR` (register
for one browser profile directory only; the tests use this), `--print-config`,
`--uninstall`. Then Load unpacked `extension/dist`.

**Releasing.** Bump the version in `package.json`, the four workspace `package.json`
files and `extension/manifest.json` (`npm run release` refuses mismatched versions),
merge, then push a tag `vX.Y.Z`. `.github/workflows/release.yml` runs the tests, builds
the release and publishes a GitHub Release with the tarball,
`hermes-browser-control-extension-X.Y.Z.zip`, `install.sh`, `uninstall.sh` and
`SHA256SUMS`; the install one-liner then picks it up from `releases/latest`. CI
(`.github/workflows/ci.yml`) runs `npm test` with Chrome for Testing on every pull
request and push to main.

`test/integration/installer.test.ts` runs `install.sh` and `uninstall.sh` against a
release built into a temp dir, with a throwaway `HOME`, a fake `hermes` that records its
arguments, and a PATH holding only the tools the scripts need: the local tarball, a
`file://` releases site (checksum, `curl | bash`, `--version`), the macOS paths
(`HCC_TEST_OS=Darwin`), node discovery, idempotency, and uninstall. Its last case loads
the installed extension in Chrome for Testing and expects `doctor` to pass.

`npm run e2e` (`e2e/presenton.test.ts`, not part of `npm test`) drives the real MCP
server through an MCP client against a live site: `tab_create`, `navigate`, approving
the site by clicking *Always allow* in the page's control bar, `screenshot`,
`read_page interactive`, clicking a top-nav link by ref, checking the URL changed,
`scroll`, `screenshot`. No sign-in or form submission. Screenshots and the `read_page`
text go to `e2e/artifacts/` (gitignored). `E2E_SITE` points it at another site.

The integration tests (`test/integration/`) launch Chrome for Testing headless with
`--load-extension=extension/dist` and a throwaway profile under `.test-profiles/`,
and install the host manifest into that profile. `ping.test.ts` talks to the socket
directly; `mcp-tabs.test.ts` drives `tab_create` → `navigate` → `tabs_list` through
the built MCP server with an MCP client; `mcp-input.test.ts` takes screenshots, clicks,
types, scrolls and drags on a local page at devicePixelRatio 2; `mcp-page.test.ts` reads a
form page with a hidden button and iframes, and clicks, types and fills it by ref;
`mcp-overlay.test.ts` checks the agent pointer (inside the overlay's closed shadow root),
that the agent's screenshots carry no overlay pixels, the control bar and manifest icons, and Pause/Stop from the control bar
and the popup; `mcp-safety.test.ts` covers site approval (clicking Allow in the in-page
prompt), the blocklist, the sensitive-field guard, dialogs and `js`; `mcp-allow-all.test.ts`
switches *Allow all sites* on and off with clicks in the popup and checks what it skips
and what it still refuses;
`mcp-pending-nav.test.ts` checks that `get_text`, `screenshot`, `click` and `read_page`
return while a navigation to a server that never answers is pending. Tests that aren't about
approval pre-approve their local origin through extension storage. They check the page
over a `--remote-debugging-port` DevTools connection. They use `CHROME_PATH` (default: the
Hermes-managed Chrome for Testing) and are skipped if that binary is missing.
Branded Google Chrome ignores `--load-extension`, so use Chrome for Testing. The tests
never touch your real browser profile.

## Safety model

- The agent acts only on tabs in the "Hermes" tab group.
- A control bar with a Stop button is visible on every controlled tab; Chrome's own
  "started debugging this browser" banner also shows while attached. The overlay
  (control bar, animated agent pointer, a glow around the viewport while a request
  runs) is injected only into tabs the agent has attached to, renders in a closed
  shadow root, and is hidden while the agent takes a screenshot.
- **Stop** (control bar or toolbar popup) answers every running and queued request
  with a `stopped_by_user` error, detaches the debugger from all tabs, and fails the
  agent's next call the same way so it learns about it; later calls work again.
  **Pause** holds new requests until Resume; a call held longer than 25 s fails with
  `paused_by_user` (telling the agent to wait for Resume), before the MCP server's 30 s
  request timeout would. The toolbar badge shows on / off / `||` / `all` (connected,
  disconnected, paused, connected with *Allow all sites*); the popup lists the Hermes tabs and has Stop all.
- **Take over.** The user takes a tab over with *Take over* in its control bar, with
  Cancel on Chrome's debugging banner, or by clicking or typing in it while the agent
  is working. Every page call on that tab then fails with `user_took_over` (telling
  the agent to stop and ask) until the user presses *Resume* in the bar. Input during
  the agent's own actions, and while a `request_user` prompt is up, doesn't count.
- **request_user** puts the agent's request ("Please log in, then press Done") in the
  control bar with *Done* and *Cancel*. One call waits at most 45 s (common MCP clients
  time out a tool call at 60 s) and returns `waiting`; `wait_user` keeps waiting, up to
  `timeoutSec`. Closing the tab or Stop answers `cancelled`.
- **Site approval.** Reading (`screenshot`, `read_page`, `find`, `get_text`,
  `read_console`, `read_network`, `tabs_list`) needs none. The first action (`click`, `type`, `key`, `scroll`, `drag`,
  `mouse_move`, `form_input`, `js`) on a new origin shows a prompt in the tab's control
  bar and in the popup: *Allow once* (until Stop or the browser closes), *Always allow
  this site* (`chrome.storage.local`), or *Deny*. The call waits up to 60 s, then fails
  with `approval_timeout` ("waiting for the user to approve"). The prompt only takes real user
  clicks (`isTrusted`), and the popup lists approved sites with Revoke. An origin is
  scheme + host + port; every `file:` page is one origin, every `data:` page another;
  `about:blank` needs none. The agent can dismiss a dialog anywhere, but can accept one
  only on an approved site. *Allow all sites* (a switch in the popup, with a confirm
  step; `allowAllSites` in `chrome.storage.local`) counts every origin as approved
  until the user turns it off; nothing on the agent side can change it.
- **Blocklist.** Opening, reading or acting on a blocked page fails with
  `site_blocked`, also after a redirect. The default list covers `chrome://` and other
  browser pages, `chrome-extension://`, the Chrome Web Store, Google account security
  and sign-in challenge pages, password managers, and payment, banking and crypto
  sites. Edit it in the popup (one `host`, `*.host`, `host/path` or `scheme://*` per
  line). Nothing on the agent side can change it.
- **Sensitive fields.** `type`, character keys and `form_input` into
  `input[type=password]` or a field whose `autocomplete` is `cc-*`, `one-time-code`,
  `current-password` or `new-password` fail with `sensitive_field`, and the error tells the agent to ask the user to
  fill the field. Every error follows one shape (what went wrong, what happened in the
  browser, the next step, a `[code]`); see [docs/errors.md](docs/errors.md).
- **Dialogs.** `Page.javascriptDialogOpening` reaches the MCP server as a
  `dialog.opened` event. Every tool result then ends with a note naming the open
  dialog, and an action that opens one returns the dialog in its result. Other calls
  on that tab fail with `dialog_open` until the `dialog` tool handles it.

## Firefox

The same tools work in Firefox 139 or newer.

### Install in Firefox (1 click)

Run the installer (above) with Firefox installed. It registers the native host in
`~/.mozilla/native-messaging-hosts/` (macOS:
`~/Library/Application Support/Mozilla/NativeMessagingHosts/`) and opens the release's
signed add-on, `hermes-browser-control-firefox-<version>.xpi`, in Firefox. Click **Add**.
If no prompt appears (Firefox wasn't running, or `--no-open`), open the link the
installer prints, or download the `.xpi` from the
[latest release](https://github.com/sudipnext/hermes-browser-control/releases/latest)
and drop it on a Firefox window. Mozilla signs the add-on (unlisted, so it isn't on
addons.mozilla.org), and it updates itself from GitHub Releases.

The add-on is also submitted to addons.mozilla.org as
[Browser Control for Hermes Agent](https://addons.mozilla.org/firefox/addon/browser-control-hermes-agent/)
(public once Mozilla has reviewed it). That copy updates through AMO and its version has
a 4th part (0.2.2.1 for release 0.2.2; `doctor` counts it as the same release); it has the same
add-on ID, so install one or the other. Either way it needs the installer above for the
native host.

The unsigned build (`extension-firefox/` in the install directory, or
`extension/dist/firefox` in a checkout) only loads temporarily: `about:debugging#/runtime/this-firefox`
→ "Load Temporary Add-on" → its `manifest.json`.

### How Firefox differs

- **What works:** every tool except `read_console` and `read_network`, which fail with
  `not_yet_supported_in_firefox` (capturing needs Chrome's DevTools protocol). Tabs in the "Hermes" group, `navigate`, `screenshot`, `get_text`,
  `js` (read mode runs in the page's world under a guard scoped to the call, since Firefox
  can't eval in an isolated world; the page's own scripts are untouched), `read_page`/`find` with refs (same tree format as Chrome; same-origin frames
  expanded, cross-origin ones marked), and the whole safety layer: site approval, Allow
  all sites, the blocklist, the sensitive-field guard, Stop and Pause, the control bar.
- **Input, synthetic or trusted:** see [Trusted input in Firefox](#trusted-input-in-firefox).
  Results say which was used: `inputMode: "synthetic"` or `"trusted"`.
- **Dialogs:** an extension can't answer Firefox's `alert`/`confirm`/`prompt`, so on Hermes
  tabs they're replaced in the page. They don't block: the page gets Cancel at once, and
  the agent sees "a confirm opened … it was dismissed". Calling `dialog` before the step
  that opens one sets the answer for the next dialog in that tab.
- **Both browsers at once:** every tool takes an optional `browser` (`"chrome"` or
  `"firefox"`). Without it, tools use the only connected browser; with both connected,
  the one you used last, and the result says which. `status` lists every browser.
- **Snap Firefox (Ubuntu):** the snap can't start programs itself, so it asks the
  xdg-desktop-portal WebExtensions portal, which reads the same
  `~/.mozilla/native-messaging-hosts/` manifest and starts the host outside the
  sandbox. The first time, GNOME asks whether Firefox may start the Hermes host;
  click **Allow** (it's remembered). The question only appears while Firefox is the
  focused window. If Firefox started in the background, `doctor` shows Firefox as not
  connected: click into Firefox and the add-on retries within 30 seconds. Checked with
  snap Firefox 161 on Ubuntu (GNOME, xdg-desktop-portal 1.21), trusted input included.
  If it never connects:
  - check that the portal is there:
    `busctl --user introspect org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop | grep WebExtensions`
  - if you clicked **Deny**, forget that answer and reload the add-on:
    `busctl --user call org.freedesktop.impl.portal.PermissionStore /org/freedesktop/impl/portal/PermissionStore org.freedesktop.impl.portal.PermissionStore Delete ss webextensions com.sudipnext.hermes_browser_control`
  - `journalctl --user -b | grep -i -E "native messaging|AccessDialog"` shows the
    portal's errors ("Could not find native messaging host" means the manifest is
    missing: run the installer again).

### Trusted input in Firefox

Firefox has no `chrome.debugger`, so by default `click`, `mouse_move`, `drag`, `scroll`,
`type` and `key` dispatch DOM events from a content script. Pages see
`isTrusted = false` (**synthetic** input). Most sites work, including React/Vue
controlled inputs, but canvas-only apps and pages that check `isTrusted` may ignore
the events.

Start Firefox with remote debugging and Hermes upgrades to **trusted** input on its own:

```bash
firefox --remote-debugging-port 9222     # snap: snap run firefox --remote-debugging-port 9222
```

The native host finds the WebDriver BiDi endpoint (the Firefox that started it, its
profile's `WebDriverBiDiServer.json`, then port 9222), opens a BiDi session and sends
`input.performActions`, which pages see as real input (`isTrusted = true`). The popup
shows "Trusted input" or "Synthetic input", and `status` reports `inputMode` with an
`inputNote` saying why. If BiDi isn't there or the tab can't be found, the action runs
synthetic instead; an action that may have run partway is reported as an error, never
sent twice. `HERMES_BROWSER_CONTROL_BIDI` overrides discovery: `off`, a port, or a
`ws://` URL (set it in the environment Firefox starts in).

Every check still runs in the extension first: site approval, the blocklist, the
sensitive-field guard and the file-chooser refusal. `form_input` always sets values
through the DOM.

**Security trade-off:** with `--remote-debugging-port`, any program running as you on
this machine can connect to `127.0.0.1:9222` and drive that Firefox completely
(read every tab, type anywhere), not only Hermes. Firefox shows a robot icon and a
striped address bar while it's on. Use a separate profile for it
(`firefox --remote-debugging-port 9222 --profile ~/.hermes-firefox`) if you don't want
that for your everyday browsing. Firefox allows one WebDriver session at a time; Hermes
ends its session after a minute without actions so other tools can have it.

| | Chrome | Firefox, synthetic | Firefox, trusted |
|---|---|---|---|
| click, type, key, scroll, drag, hover | trusted (CDP) | DOM events (`isTrusted = false`) | WebDriver BiDi (`isTrusted = true`) |
| canvas apps, pages that check `isTrusted` | ✓ | may ignore input | ✓ |
| file chooser | opens the native dialog (the agent can't pick a file) | `untrusted_input_rejected` | `untrusted_input_rejected` |
| `alert` / `confirm` / `prompt` | blocking, answered by `dialog` | replaced, don't block | replaced, don't block |
| `read_page` tree | accessibility tree | built from the DOM | built from the DOM |
| setup | none | none | start Firefox with `--remote-debugging-port` |

## Status

Work in progress — see the open pull requests.

## License

[MIT](LICENSE)
