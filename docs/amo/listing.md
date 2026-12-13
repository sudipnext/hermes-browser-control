# addons.mozilla.org listing

The listing text for **Browser Control for Hermes Agent** on addons.mozilla.org (AMO).
`scripts/amo-submit.mjs` (run by the *AMO listed submission* workflow) sends the
```text blocks below as they are: AMO shows plain text (newlines kept), not Markdown.
Edit them here, not on the developer hub, or the next submission overwrites the hub.

## Name

```text
Browser Control for Hermes Agent
```

## Slug

The add-on's URL: `https://addons.mozilla.org/firefox/addon/<slug>/`.

```text
browser-control-hermes-agent
```

## Summary

At most 250 characters.

```text
Lets your local Hermes Agent use your real, signed-in Firefox: tabs, clicks, typing, screenshots and page reading, only in a "Hermes" tab group, with a visible cursor and Stop. Local only, no cloud. Needs the free native host installer.
```

## Description

```text
Browser Control for Hermes Agent lets Hermes Agent (https://hermes-agent.nousresearch.com), the AI agent you run on your own computer, use your real Firefox: the profile you are already signed in to, with your logins, cookies and other add-ons. Headless automation tools usually start a fresh, empty browser that has to log in again; here the agent works visibly in your own browser and you can step in at any time.

IMPORTANT: this add-on does nothing on its own. It needs Hermes Agent and the companion native host, which you install with one command (Linux and macOS):

curl -fsSL https://github.com/sudipnext/hermes-browser-control/releases/latest/download/install.sh | bash

The installer sets up the native messaging host, registers the browser tools with Hermes, and checks that everything is connected (run "hermes-browser-control doctor" any time). Without it the toolbar popup shows "Disconnected".

How it works: everything stays on your computer. The add-on talks to the native host through Firefox's native messaging, and the host talks to Hermes over a local socket only your user can open. No cloud relay, no account, no open network port.

What Hermes can do, in its own tabs:
- open, switch, navigate and close tabs
- take screenshots and read pages (text and an accessibility tree with element references)
- click, type, press keys, scroll, drag and fill in forms
- run a script in a page and answer page dialogs

How you stay in control:
- Hermes only sees and acts on tabs in a tab group named "Hermes". Your other tabs are invisible to it; drag a tab out of the group to take it back.
- A controlled tab shows the agent's cursor, a glow while it works, and a control bar with Pause and Stop. Stop cancels everything the agent is doing, at once.
- The first action on each new site asks you first: Allow once, Always allow this site, or Deny. Approved sites are listed in the toolbar popup with Revoke.
- "Allow all sites" (skip those prompts) is off by default and asks you to confirm before it turns on.
- Hermes can't type into password, one-time-code or credit card fields; it asks you to fill those. Browser pages, password managers, payment, banking and crypto sites are blocked by default (you can edit the list).

Who it's for: Hermes Agent users who want the agent to get things done on sites they already use, while watching it and keeping the final say.

Privacy: no analytics, no telemetry, no servers. Page content goes only to the native host on your computer and from there to your own Hermes Agent over a local socket.

Free and open source (MIT): https://github.com/sudipnext/hermes-browser-control
```

## Categories

AMO category slugs, one per line. None of AMO's topic categories (tabs, web
development, privacy & security, ...) describes "lets an AI agent use the browser",
so it goes under Other.

```text
other
```

## Homepage

```text
https://github.com/sudipnext/hermes-browser-control
```

## Support URL

```text
https://github.com/sudipnext/hermes-browser-control/issues
```

## License

AMO license slug of the version.

```text
MIT
```

## Screenshot captions

One `file: caption` per line for `docs/amo/screenshots/` (uploaded in file name
order when the listing has no screenshots yet).

```text
1-control-bar.png: Hermes at work in a tab of the "Hermes" group: it typed a search, its pointer is on the button, and the control bar has Pause and Stop
2-site-approval.png: The first action on a new site waits for you: Allow once, Always allow this site, or Deny
3-popup.png: The toolbar popup: connection, the Hermes tabs, approved sites and the Allow all sites switch (off by default)
```
