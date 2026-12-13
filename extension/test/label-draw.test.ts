import { layoutLabels, type ImageMapping } from "@hermes-browser-control/shared";
import { describe, expect, it } from "vitest";
import { OUTLINE_WIDTH, drawLabels, type LabelContext } from "../src/label-draw.js";

/** Records draw calls with the style in effect at the time. */
function fakeContext() {
  const calls: Array<{ op: string; args: unknown[]; style: Record<string, unknown> }> = [];
  const state = {
    lineWidth: 1,
    strokeStyle: "#000" as LabelContext["strokeStyle"],
    fillStyle: "#000" as LabelContext["fillStyle"],
    font: "10px sans-serif",
    textAlign: "start" as CanvasTextAlign,
    textBaseline: "alphabetic" as CanvasTextBaseline,
    globalAlpha: 1,
  };
  const stack: (typeof state)[] = [];
  const record =
    (op: string) =>
    (...args: unknown[]) =>
      calls.push({ op, args, style: { ...ctx } });
  const ctx = Object.assign(state, {
    strokeRect: record("strokeRect"),
    fillRect: record("fillRect"),
    fillText: record("fillText"),
    save: () => stack.push({ ...state }),
    restore: () => Object.assign(state, stack.pop()),
  }) as LabelContext & typeof state;
  return { ctx, calls, state };
}

const mapping: ImageMapping = { originX: 0, originY: 0, scale: 1, width: 800, height: 600 };

describe("drawLabels", () => {
  const { labels } = layoutLabels(
    [
      { ref: "e1", role: "button", name: "Save", box: { x: 100, y: 100, width: 80, height: 30 } },
      { ref: "e2", role: "link", name: "Help", box: { x: 300, y: 100, width: 60, height: 20 } },
    ],
    mapping,
  );

  it("draws thin outlines with a light halo, then badges with their numbers on top", () => {
    const { ctx, calls } = fakeContext();
    drawLabels(ctx, labels);
    const ops = calls.map((c) => c.op);
    // All outlines (halo + colour per label) come before any badge.
    expect(ops.slice(0, 4)).toEqual(["strokeRect", "strokeRect", "strokeRect", "strokeRect"]);
    expect(ops.slice(4)).not.toContain("strokeRect");
    const outline = calls[1]!;
    expect(outline.style).toMatchObject({ lineWidth: OUTLINE_WIDTH, strokeStyle: labels[0]!.color, globalAlpha: 1 });
    expect(calls[0]!.style).toMatchObject({ strokeStyle: "#ffffff" });
    // Inside the element's box, so the line doesn't spill onto neighbours.
    const [x, y, w, h] = outline.args as number[];
    expect(x).toBeGreaterThanOrEqual(100);
    expect(y).toBeGreaterThanOrEqual(100);
    expect(x! + w!).toBeLessThanOrEqual(180);
    expect(y! + h!).toBeLessThanOrEqual(130);

    const texts = calls.filter((c) => c.op === "fillText");
    expect(texts.map((t) => t.args[0])).toEqual(["1", "2"]);
    expect(texts[0]!.style).toMatchObject({ fillStyle: "#ffffff", textAlign: "center", font: expect.stringMatching(/bold 11px/) });
    // Centred in its badge.
    const b = labels[0]!.badge;
    expect(texts[0]!.args[1]).toBe(b.x + b.width / 2);
    const fills = calls.filter((c) => c.op === "fillRect");
    expect(fills.some((f) => f.style.fillStyle === labels[0]!.color && f.args[0] === b.x && f.args[1] === b.y)).toBe(true);
  });

  it("leaves the context's state as it found it and draws nothing for no labels", () => {
    const { ctx, calls, state } = fakeContext();
    drawLabels(ctx, labels);
    expect(state).toMatchObject({ lineWidth: 1, strokeStyle: "#000", fillStyle: "#000", globalAlpha: 1, font: "10px sans-serif" });
    const before = calls.length;
    drawLabels(ctx, []);
    expect(calls.length).toBe(before);
  });
});
