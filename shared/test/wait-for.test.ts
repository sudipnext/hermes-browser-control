import { describe, expect, it } from "vitest";
import {
  DEFAULT_WAIT_FOR_TIMEOUT_MS,
  ErrorCodes,
  MethodError,
  describeConditions,
  parseUrlPattern,
  parseWaitFor,
  urlMatches,
} from "../src/index.js";

function invalid(params: unknown): string {
  try {
    parseWaitFor(params);
  } catch (err) {
    expect(err).toBeInstanceOf(MethodError);
    expect((err as MethodError).code).toBe(ErrorCodes.InvalidParams);
    return (err as Error).message;
  }
  throw new Error("expected invalid_params");
}

describe("parseUrlPattern / urlMatches", () => {
  it("treats plain strings as substrings, ? included", () => {
    const p = parseUrlPattern("/orders?page=2");
    expect(p.kind).toBe("substring");
    expect(urlMatches(p, "https://shop.test/orders?page=2&x=1")).toBe(true);
    expect(urlMatches(p, "https://shop.test/orders?page=3")).toBe(false);
  });

  it("treats * as a glob over the whole URL", () => {
    const p = parseUrlPattern("*/orders/*");
    expect(p.kind).toBe("glob");
    expect(urlMatches(p, "https://shop.test/orders/42")).toBe(true);
    expect(urlMatches(p, "https://shop.test/cart")).toBe(false);
    // Anchored: the literal parts must line up with the ends.
    expect(urlMatches(parseUrlPattern("https://shop.test/*"), "http://other.test/https://shop.test/")).toBe(false);
    // Regex characters in the literal parts are literal.
    expect(urlMatches(parseUrlPattern("*.test/a+b*"), "https://x.test/a+b/c")).toBe(true);
    expect(urlMatches(parseUrlPattern("*.test/a+b*"), "https://x.test/aab/c")).toBe(false);
  });

  it("treats /.../flags as a regular expression", () => {
    const p = parseUrlPattern("/\\/item\\/\\d+$/i");
    expect(p).toMatchObject({ kind: "regex", flags: "i" });
    expect(urlMatches(p, "https://x.test/ITEM/12")).toBe(true);
    expect(urlMatches(p, "https://x.test/item/12/edit")).toBe(false);
  });

  it("rejects a broken regex", () => {
    expect(invalid({ url: "/(unclosed/" })).toMatch(/not a valid regular expression/);
  });
});

describe("parseWaitFor", () => {
  it("needs at least one condition", () => {
    expect(invalid({})).toMatch(/at least one condition/);
    expect(invalid({ timeoutMs: 500 })).toMatch(/at least one condition/);
    expect(invalid({ networkIdle: false })).toMatch(/at least one condition/);
  });

  it("normalises text and keeps every condition", () => {
    const spec = parseWaitFor({
      text: "  Results\n  for   shoes ",
      textGone: "Loading",
      selector: " .result ",
      selectorGone: ".spinner",
      refGone: "e4",
      url: "*/search*",
      title: "Search",
      networkIdle: true,
      timeoutMs: 2500,
    });
    expect(spec).toMatchObject({
      text: "Results for shoes",
      textGone: "Loading",
      selector: ".result",
      selectorGone: ".spinner",
      refGone: "e4",
      title: "Search",
      networkIdle: true,
      timeoutMs: 2500,
    });
    expect(spec.url?.kind).toBe("glob");
    expect(describeConditions(spec)).toEqual([
      'text "Results for shoes"',
      'textGone "Loading"',
      'selector ".result"',
      'selectorGone ".spinner"',
      "refGone e4",
      'url "*/search*"',
      'title "Search"',
      "networkIdle",
    ]);
  });

  it("defaults the timeout and caps it at 60 s", () => {
    expect(parseWaitFor({ text: "x" }).timeoutMs).toBe(DEFAULT_WAIT_FOR_TIMEOUT_MS);
    expect(parseWaitFor({ text: "x", timeoutMs: 60_000 }).timeoutMs).toBe(60_000);
    expect(invalid({ text: "x", timeoutMs: 60_001 })).toMatch(/timeoutMs/);
    expect(invalid({ text: "x", timeoutMs: 0 })).toMatch(/timeoutMs/);
  });

  it("rejects empty strings, bad refs and ref with refGone", () => {
    expect(invalid({ text: "   " })).toMatch(/text must be a non-empty string/);
    expect(invalid({ ref: "button" })).toMatch(/ref must look like "e12"/);
    expect(invalid({ ref: "e1", refGone: "e2" })).toMatch(/not both/);
    expect(invalid({ networkIdle: "yes" })).toMatch(/networkIdle/);
  });
});
