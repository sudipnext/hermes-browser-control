// Page reading end to end: read_page refs, find, get_text, and click / type /
// scroll / form_input by ref against a local page with a form, a select, a
// hidden button, a same-origin iframe and a cross-origin one, in headless
// Chrome for Testing at devicePixelRatio 2. Page state is checked over a
// separate DevTools connection.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpClient } from "./cdp.js";
import { TestBrowser, chromeAvailable, mcpServerEntry, sleep } from "./harness.js";
import { SHOP_PAGE } from "./shop-fixture.js";

const CHILD = `<!doctype html><title>child</title>
<button id="inner" onclick="window.innerClicks = (window.innerClicks || 0) + 1">Inner button</button>`;

const page = (port: number) => `<!doctype html>
<title>Page test</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  iframe { width: 300px; height: 80px; border: 0; display: block; }
  #scroller { width: 200px; height: 80px; overflow: auto; }
  #scroller div { height: 1000px; }
</style>
<header><nav><a href="/other">Other page</a></nav></header>
<main>
  <h1>Signup form</h1>
  <p>Please fill in the form below to create your account.</p>
  <form id="f" aria-label="Signup">
    <label>Name <input id="name" autocomplete="off"></label>
    <label for="color">Color</label>
    <select id="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>
    <label><input type="checkbox" id="agree"> Agree to terms</label>
    <label><input type="radio" name="size" id="small" value="s"> Small</label>
    <label><input type="radio" name="size" id="large" value="l"> Large</label>
    <textarea id="notes" aria-label="Notes"></textarea>
    <button id="go" type="button">Go</button>
    <button id="hidden" type="button" style="display:none">Hidden button</button>
    <button id="invisible" type="button" style="visibility:hidden">Invisible button</button>
    <button id="zero" type="button" style="width:0;height:0;padding:0;border:0;overflow:hidden">Zero button</button>
  </form>
  <div id="scroller" tabindex="0" aria-label="Scroll box"><div>tall</div></div>
  <iframe id="same" src="/child"></iframe>
  <iframe id="cross" src="http://localhost:${port}/child"></iframe>
  <div style="height: 1500px"></div>
  <button id="far" type="button">Far button</button>
</main>
<script>
  window.state = { go: 0, far: 0, changes: [] };
  go.addEventListener("click", () => state.go++);
  far.addEventListener("click", () => state.far++);
  for (const el of [color, agree, small, large, notes]) el.addEventListener("change", () => state.changes.push(el.id));
</script>`;

const OTHER = `<!doctype html><title>Other</title><button>Other button</button>`;

describe.skipIf(!chromeAvailable)("page reading and refs against Chrome", () => {
  const browser = new TestBrowser("page");
  let client: Client;
  let cdp: CdpClient;
  let http: Server;
  let origin: string;
  let pageUrl: string;
  let serverStderr = "";
  let tree = "";

  async function callRaw(name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  }

  function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
  }

  async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${textOf(result)}\nserver stderr:\n${serverStderr}`);
    return textOf(result);
  }

  const call = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await callText(name, args));
  const evaluate = <T = any>(expression: string) => cdp.evaluate<T>(pageUrl, expression);

  /** The ref on the line for `role "name"`. */
  function refFor(role: string, name: string, from = tree): string {
    const line = from.split("\n").find((l) => l.includes(`- ${role} ${JSON.stringify(name)} [`));
    const ref = line?.match(/\[(e\d+)\]/)?.[1];
    if (!ref) throw new Error(`no ref for ${role} "${name}" in:\n${from}`);
    return ref;
  }

  beforeAll(async () => {
    http = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const port = (http.address() as AddressInfo).port;
      res.end(req.url === "/child" ? CHILD : req.url === "/other" ? OTHER : req.url === "/shop" ? SHOP_PAGE : page(port));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    pageUrl = `${origin}/form`;

    const install = browser.install();
    expect(install.status, install.stderr).toBe(0);
    browser.launch(["--window-size=1000,700", "--force-device-scale-factor=2", "--remote-debugging-port=0"]);
    await browser.waitForSocket();
    cdp = await CdpClient.connect(browser.profileDir);
    await cdp.approveSites([origin]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerEntry],
      env: { ...(process.env as Record<string, string>), HERMES_BROWSER_CONTROL_SOCKET: browser.socketPath },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => (serverStderr += d));
    client = new Client({ name: "integration-test", version: "0" });
    await client.connect(transport);

    await call("tab_create", { url: pageUrl });
    // Let both iframes finish loading.
    for (let i = 0; i < 50 && !(await evaluate<boolean>("same.contentDocument?.readyState === 'complete'")); i++) {
      await sleep(100);
    }
  });

  afterAll(async () => {
    await client?.close();
    cdp?.close();
    await browser.dispose();
    await new Promise((r) => http?.close(r));
  });

  it("read_page returns a compact tree with refs, skipping hidden elements", async () => {
    tree = await callText("read_page");
    expect(tree).toMatch(
      /^Page: Page test\nURL: http:\/\/127\.0\.0\.1:\d+\/form\n\(tab \d+, \d+ refs, \d+ of max 20000 chars, \d+ elements \(cap 20000\), 1 frame\(s\) not expanded\)\n\n/,
    );
    expect(tree).toContain('- RootWebArea "Page test"');
    expect(tree).toMatch(/- main \[e\d+\]/);
    expect(tree).toContain('- heading "Signup form" level=1');
    expect(tree).toMatch(/- form "Signup" \[e\d+\]/);
    expect(tree).toMatch(/- combobox "Color" \[e\d+\] value="Red" options=\["Red", "Green", "Blue"\]/);
    expect(tree).toMatch(/- checkbox "Agree to terms" \[e\d+\]/);
    expect(tree).toMatch(/- button "Far button" \[e\d+\] offscreen/);
    expect(tree).toContain('text "Please fill in the form below to create your account."');
    for (const hidden of ["Hidden button", "Invisible button", "Zero button"]) expect(tree).not.toContain(hidden);
    // The same-origin iframe is expanded; the cross-origin one is marked.
    expect(tree).toMatch(/- Iframe\n\s+- RootWebArea "child"\n\s+- button "Inner button" \[e\d+\]/);
    expect(tree).toMatch(/- Iframe \(frame not expanded[^)]*\)/);
    refFor("textbox", "Name");
    refFor("button", "Go");
  });

  it("the interactive filter drops plain text but keeps the same refs", async () => {
    const interactive = await callText("read_page", { filter: "interactive" });
    expect(interactive).not.toContain("Please fill in");
    expect(refFor("button", "Go", interactive)).toBe(refFor("button", "Go"));
    expect(refFor("textbox", "Name", interactive)).toBe(refFor("textbox", "Name"));
    tree = interactive;
  });

  it("truncates at max_chars with a note", async () => {
    const short = await callText("read_page", { max_chars: 300 });
    const body = short.slice(short.indexOf("\n\n") + 2);
    const lines = body.split("\n");
    expect(lines.at(-1)).toMatch(/^… truncated: showing \d+ of \d+ lines .*max_chars 300\)\. Narrow it: filter "interactive"/);
    expect(short).toContain(", truncated: see the end of the tree");
    expect(lines.slice(0, -1).join("\n").length).toBeLessThanOrEqual(300);
    tree = await callText("read_page");
  });

  it("keeps refs across reads and narrows to one subtree or the viewport", async () => {
    expect(await callText("read_page")).toBe(tree);
    const form = refFor("form", "Signup");
    const sub = await callText("read_page", { ref: form });
    const body = sub.slice(sub.indexOf("\n\n") + 2);
    expect(body.split("\n")[0]).toBe(`- form "Signup" [${form}]`);
    expect(body).toContain(`button "Go" [${refFor("button", "Go")}]`);
    expect(body).not.toContain("Signup form");
    const visible = await callText("read_page", { viewport_only: true });
    expect(visible).toContain(`button "Go" [${refFor("button", "Go")}]`);
    expect(visible).not.toContain("Far button");
  });

  it("clicks and types by ref", async () => {
    const clicked = await call("click", { ref: refFor("button", "Go") });
    expect(clicked.ref).toBe(refFor("button", "Go"));
    expect(await evaluate("state.go")).toBe(1);

    await call("type", { ref: refFor("textbox", "Name"), text: "Ada" });
    expect(await evaluate("document.activeElement.id")).toBe("name");
    expect(await evaluate("document.getElementById('name').value")).toBe("Ada");
  });

  it("a labeled screenshot of the form lists refs that click and type into the right elements", async () => {
    const result = await callRaw("screenshot", { labels: true, format: "png" });
    expect(result.isError, textOf(result)).toBeFalsy();
    const [image, meta, block] = result.content;
    expect(image?.type).toBe("image");
    expect(meta?.type === "text" && JSON.parse(meta.text)).not.toHaveProperty("labels");
    const listing = block?.type === "text" ? block.text : "";
    if (process.env.LABELED_SHOT_OUT && image?.type === "image") {
      writeFileSync(process.env.LABELED_SHOT_OUT, Buffer.from(image.data, "base64"));
      writeFileSync(`${process.env.LABELED_SHOT_OUT}.txt`, listing);
    }
    const lines = listing.split("\n");
    expect(lines[0]).toMatch(/^Labels \(\d+\)\. Act by ref/);
    const labeled = (role: string, name: string) => {
      const line = lines.find((l) => new RegExp(`^\\[\\d+\\] ref=e\\d+ ${role} ${JSON.stringify(name)}( |$)`).test(l));
      if (!line) throw new Error(`no label for ${role} "${name}" in:\n${listing}`);
      return line.match(/ref=(e\d+)/)![1]!;
    };
    // The same refs read_page gives, numbered 1..n, and only for elements in view.
    expect(labeled("button", "Go")).toBe(refFor("button", "Go"));
    expect(labeled("textbox", "Name")).toBe(refFor("textbox", "Name"));
    expect(lines[1]).toMatch(/^\[1\] /);
    expect(listing).toMatch(/button "Go" \(container: .*Signup/);
    expect(listing).not.toContain("Far button");
    for (const hidden of ["Hidden button", "Invisible button", "Zero button"]) expect(listing).not.toContain(hidden);
    // The page itself is untouched: nothing was drawn into the DOM.
    expect(await evaluate("document.querySelectorAll('[data-hermes-label], canvas').length")).toBe(0);

    const goes = await evaluate<number>("state.go");
    await call("click", { ref: labeled("button", "Go") });
    expect(await evaluate("state.go")).toBe(goes + 1);
    await call("type", { ref: labeled("textbox", "Name"), text: "!" });
    expect(await evaluate("document.activeElement.id")).toBe("name");
    expect(await evaluate("document.getElementById('name').value")).toBe("Ada!");
    // Every form control in view got a number.
    labeled("checkbox", "Agree to terms");
    labeled("combobox", "Color");
  });

  it("form_input sets a select, a checkbox, a radio and a textarea", async () => {
    expect(await call("form_input", { ref: refFor("combobox", "Color"), value: "Green" })).toMatchObject({ value: "g" });
    expect(await call("form_input", { ref: refFor("checkbox", "Agree to terms"), value: true })).toMatchObject({
      checked: true,
    });
    expect(await call("form_input", { ref: refFor("radio", "Large"), value: true })).toMatchObject({ checked: true });
    expect(await call("form_input", { ref: refFor("textbox", "Notes"), value: "line 1\nline 2" })).toMatchObject({
      value: "line 1\nline 2",
    });
    expect(
      await evaluate("({ color: color.value, agree: agree.checked, large: large.checked, notes: notes.value, changes: state.changes })"),
    ).toEqual({ color: "g", agree: true, large: true, notes: "line 1\nline 2", changes: ["color", "agree", "large", "notes"] });

    const bad = await callRaw("form_input", { ref: refFor("combobox", "Color"), value: "Purple" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/^form_input on e\d+: no option "Purple"; options: "Red", "Green", "Blue"\. The field was not changed\. .*\[invalid_params\]$/);
    const notControl = await callRaw("form_input", { ref: refFor("button", "Go"), value: "x" });
    expect(textOf(notControl)).toMatch(/not <button type=button>; use click or type instead/);
  });

  it("clicks a button inside the same-origin iframe by ref", async () => {
    await call("click", { ref: refFor("button", "Inner button") });
    expect(await evaluate("same.contentWindow.innerClicks")).toBe(1);
  });

  it("scrolls an element into view before clicking it, and scrolls by ref", async () => {
    expect(await evaluate("document.scrollingElement.scrollTop")).toBe(0);
    await call("click", { ref: refFor("button", "Far button") });
    expect(await evaluate("state.far")).toBe(1);
    expect(await evaluate<number>("document.scrollingElement.scrollTop")).toBeGreaterThan(0);

    await call("scroll", { ref: (await call("find", { query: "Scroll box" })).matches[0].ref, deltaY: 200 });
    let top = 0;
    for (let i = 0; i < 50 && !(top > 0); i++) {
      top = await evaluate<number>("scroller.scrollTop");
      if (!(top > 0)) await sleep(50);
    }
    expect(top).toBeGreaterThan(0);
  });

  it("find returns refs for text and role queries", async () => {
    const go = await call("find", { query: "go", role: "button" });
    expect(go.matches).toEqual([
      {
        ref: refFor("button", "Go"),
        role: "button",
        name: "Go",
        inViewport: expect.any(Boolean),
        container: "Signup",
        line: `button "Go" [${refFor("button", "Go")}]`,
      },
    ]);
    const text = await call("find", { query: "create your account" });
    expect(text.matches[0]).toMatchObject({ within: expect.stringMatching(/^e\d+$/), line: expect.stringContaining("text ") });
    expect((await call("find", { role: "radio" })).total).toBe(2);
  });

  it("get_text returns the main text", async () => {
    const text = await callText("get_text");
    expect(text).toMatch(/^Page: Page test\nURL: .*\/form\n\(tab \d+, text of main\)\n\n/);
    expect(text).toContain("Signup form");
    expect(text).toContain("Please fill in the form below to create your account.");
  });

  it("a removed element or a ref after navigation fails with stale_ref", async () => {
    const goRef = refFor("button", "Go");
    await evaluate("document.getElementById('go').remove()");
    const removed = await callRaw("click", { ref: goRef });
    expect(textOf(removed)).toMatch(
      /^Element e\d+ \(button "Go"\) is no longer in the page, and it couldn't be re-resolved: no button "Go" is on the page now\. Nothing was clicked\. Next: .*read_page.*\[stale_ref\]$/,
    );

    // report: "none": no effects snapshot of the new page, so the registry still holds the old one.
    await call("navigate", { url: `${origin}/other`, report: "none" });
    const stale = await callRaw("click", { ref: goRef });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toMatch(/stale: the page navigated .* Nothing was clicked\. Next: Call find or read_page for fresh refs.*\[stale_ref\]$/);

    // find needs no read_page: it reads the new page itself.
    const other = await call("find", { query: "other button" });
    expect(other.matches[0]).toMatchObject({ role: "button", name: "Other button", ref: expect.stringMatching(/^e\d+$/) });
    expect(textOf(await callRaw("click", { ref: goRef }))).toMatch(/is stale: it is from an earlier page of tab \d+.*\[stale_ref\]$/);
    const fresh = await callText("read_page");
    expect(refFor("button", "Other button", fresh)).toBe(other.matches[0].ref);
    expect((await callRaw("click", { ref: other.matches[0].ref })).isError).toBeFalsy();
    const unknown = await callRaw("click", { ref: "e999" });
    expect(textOf(unknown)).toMatch(/no ref e999.*Next: .*read_page.*\[invalid_params\]/);
  });

  describe("an SPA that re-renders, with duplicate buttons", () => {
    const shop = <T = any>(expression: string) => cdp.evaluate<T>(`${origin}/shop`, expression);
    const findRed = async () => (await call("find", { query: "add red mug to cart" })).matches[0];

    it("find works on a fresh page and tells duplicate buttons apart by container", async () => {
      await call("navigate", { url: `${origin}/shop` });
      const found = await call("find", { query: "add to cart" });
      const carts = found.matches.filter((m: { name: string }) => m.name === "Add to cart");
      expect(carts.map((m: { container: string }) => m.container)).toEqual(["Blue mug $12", "Red mug $9"]);
      for (const m of carts) expect(m).toMatchObject({ role: "button", inViewport: true, ref: expect.stringMatching(/^e\d+$/) });
      expect(await findRed()).toMatchObject({ name: "Add to cart", container: "Red mug $9", ref: carts[1].ref });
      expect((await call("find", { query: "you@example.com" })).matches[0]).toMatchObject({ role: "textbox", name: "Email" });
      // read_page shows the refs find gave.
      const shopTree = await callText("read_page");
      expect(shopTree).toContain(`button "Add to cart" [${carts[1].ref}]`);
    });

    it("re-resolves a ref whose element a re-render replaced, and says so", async () => {
      const red = (await findRed()).ref;
      await call("click", { ref: red });
      expect(await shop("cart")).toEqual(["red"]);

      await shop("render()");
      const clicked = await call("click", { ref: red });
      expect(clicked.reResolved).toBe(
        `${red} was re-resolved: the page had replaced the element, so ${red} now points to the new button "Add to cart" in "Red mug $9", which was used.`,
      );
      expect(await shop("cart")).toEqual(["red", "red"]);
      // The ref now belongs to the new element: no re-resolution the next time, and find agrees.
      expect((await call("click", { ref: red })).reResolved).toBeUndefined();
      expect((await findRed()).ref).toBe(red);

    });

    it("fails with stale_ref when the replacement is ambiguous or gone", async () => {
      const red = (await findRed()).ref;
      const blue = (await call("find", { query: "add blue mug to cart" })).matches[0].ref;
      await shop("products.push(['red2', 'Red mug', '$9']); render()");
      const ambiguous = textOf(await callRaw("click", { ref: red }));
      expect(ambiguous).toMatch(
        /^Element e\d+ \(button "Add to cart"\) is no longer in the page, and it couldn't be re-resolved: 2 elements now match button "Add to cart" and it can't be told which one it was\. Nothing was clicked\. Next: Call find or read_page.*\[stale_ref\]$/,
      );
      await shop("products.length = 0; render()");
      expect(textOf(await callRaw("click", { ref: blue }))).toMatch(/no button "Add to cart" is on the page now\. Nothing was clicked\..*\[stale_ref\]$/);
      expect(await shop("cart")).toEqual(["red", "red", "red"]);
    });

    it("acts on a target: ambiguous does nothing, within and nth pick one, the result names it", async () => {
      await call("navigate", { url: `${origin}/shop` });
      const ambiguous = textOf(await callRaw("click", { target: { text: "add to cart" } }));
      expect(ambiguous).toMatch(
        /^2 elements match target \{text "add to cart"\}: e\d+ button "Add to cart" in "Blue mug \$12"; e\d+ button "Add to cart" in "Red mug \$9"\. Nothing was clicked\. Next: .*within.*\[ambiguous_target\]$/,
      );
      expect(await shop("cart")).toEqual([]);

      const red = await call("click", { target: { text: "Add to cart", within: "Red mug" } });
      expect(red).toMatchObject({ role: "button", name: "Add to cart", ref: (await findRed()).ref, x: expect.any(Number), y: expect.any(Number) });
      await call("click", { target: { role: "button", name: "Add to cart", nth: 0 } });
      await call("click", { target: { text: "Subscribe", exact: true } });
      expect(await shop("cart")).toEqual(["red", "blue", "subscribe"]);

      expect(textOf(await callRaw("click", { target: { text: "Unsubscribe" } }))).toMatch(/only matches disabled elements.*\[target_not_actionable\]$/);
      expect(textOf(await callRaw("click", { target: { text: "Checkout" } }))).toMatch(/^No visible element matches target \{text "Checkout"\}.*\[target_not_found\]$/);
    });

    it("refuses a covered target and names what covers it", async () => {
      await shop("cover()");
      const covered = textOf(await callRaw("click", { target: { text: "Subscribe" } }));
      expect(covered).toMatch(/resolved to e\d+ button "Subscribe".*<div#banner "We use cookies"> is on top of it.*Nothing was clicked.*\[target_covered\]$/);
      expect(await shop("cart")).toEqual(["red", "blue", "subscribe"]);
      await shop("document.getElementById('banner').remove()");
    });

    it("form_input and type by target, including a contenteditable editor", async () => {
      expect(await call("form_input", { target: { label: "Email" }, value: "ada@example.com" })).toMatchObject({
        role: "textbox",
        name: "Email",
        value: "ada@example.com",
      });
      const message = await call("form_input", { target: { role: "textbox", name: "Message" }, value: "Hello there" });
      expect(message).toMatchObject({ name: "Message", value: "Hello there" });
      expect(await shop("document.getElementById('message').textContent")).toBe("Hello there");
      expect(await shop("edits.length > 0")).toBe(true);
      await call("form_input", { target: { label: "Message" }, value: "" });
      expect(await shop("document.getElementById('message').textContent")).toBe("");

      await call("form_input", { target: { placeholder: "you@example.com" }, value: "" });
      const typed = await call("type", { target: { placeholder: "you@example" }, text: "x@y.z" });
      expect(typed).toMatchObject({ role: "textbox", name: "Email" });
      expect(await shop("document.querySelector('input').value")).toBe("x@y.z");
      expect(await call("scroll", { target: { text: "Blue mug" } })).toMatchObject({ scrolledIntoView: true, role: "heading" });
    });
  });
});
