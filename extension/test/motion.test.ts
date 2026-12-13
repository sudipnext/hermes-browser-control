import { describe, expect, it } from "vitest";
import {
  INSTANT_DISTANCE,
  MAX_DURATION_MS,
  MAX_TILT,
  minimumJerk,
  motionDuration,
  planMotion,
  type MotionPlan,
} from "../src/motion.js";

const last = (plan: MotionPlan) => plan.keyframes[plan.keyframes.length - 1]!;
const distanceFromChord = (p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / Math.hypot(b.x - a.x, b.y - a.y);

describe("motionDuration", () => {
  it("is instant for a move of a pixel or two", () => {
    expect(motionDuration(0)).toBe(0);
    expect(motionDuration(INSTANT_DISTANCE - 0.1)).toBe(0);
    expect(motionDuration(Number.NaN)).toBe(0);
  });

  it("is near-instant for tiny moves and about 120 ms for a short hop", () => {
    expect(motionDuration(5)).toBeLessThan(25);
    expect(motionDuration(48)).toBe(120);
  });

  it("grows with the log of the distance and caps at 400 ms", () => {
    const d100 = motionDuration(100);
    const d200 = motionDuration(200);
    const d400 = motionDuration(400);
    expect(d100).toBeLessThan(d200);
    expect(d200).toBeLessThan(d400);
    // Doubling the distance adds a roughly constant step, not double the time.
    expect(d400 - d200).toBeLessThan(d200);
    expect(motionDuration(2000)).toBe(MAX_DURATION_MS);
    expect(motionDuration(100_000)).toBe(MAX_DURATION_MS);
  });
});

describe("minimumJerk", () => {
  it("runs 0 -> 1, symmetric, flat at both ends", () => {
    expect(minimumJerk(0)).toBe(0);
    expect(minimumJerk(1)).toBe(1);
    expect(minimumJerk(0.5)).toBeCloseTo(0.5, 10);
    expect(minimumJerk(0.01)).toBeLessThan(0.001);
    expect(minimumJerk(-1)).toBe(0);
    expect(minimumJerk(2)).toBe(1);
  });
});

describe("planMotion", () => {
  it("starts at from, ends exactly on the target, upright", () => {
    const plan = planMotion({ x: 10, y: 20 }, { x: 410, y: 220 });
    expect(plan.keyframes[0]).toMatchObject({ offset: 0, x: 10, y: 20, angle: 0 });
    expect(last(plan)).toEqual({ offset: 1, x: 410, y: 220, angle: 0 });
  });

  it("has strictly increasing offsets within 0..1", () => {
    const plan = planMotion({ x: 0, y: 0 }, { x: 300, y: 50 });
    const offsets = plan.keyframes.map((k) => k.offset);
    for (let i = 1; i < offsets.length; i++) expect(offsets[i]!).toBeGreaterThan(offsets[i - 1]!);
    expect(offsets[0]).toBe(0);
    expect(offsets.at(-1)).toBe(1);
  });

  it("jumps for tiny moves and under reduced motion", () => {
    const tiny = planMotion({ x: 0, y: 0 }, { x: 1, y: 1 });
    expect(tiny.duration).toBe(0);
    expect(tiny.keyframes).toEqual([
      { offset: 0, x: 1, y: 1, angle: 0 },
      { offset: 1, x: 1, y: 1, angle: 0 },
    ]);
    const reduced = planMotion({ x: 0, y: 0 }, { x: 500, y: 300 }, { reducedMotion: true });
    expect(reduced.duration).toBe(0);
    expect(reduced.keyframes.every((k) => k.x === 500 && k.y === 300 && k.angle === 0)).toBe(true);
  });

  it("bows gently off the straight line, in proportion to the distance and capped", () => {
    const bow = (to: { x: number; y: number }) => {
      const from = { x: 0, y: 0 };
      const plan = planMotion(from, to);
      return Math.max(...plan.keyframes.map((k) => distanceFromChord(k, from, to)));
    };
    const short = bow({ x: 100, y: 0 });
    const long = bow({ x: 400, y: 0 });
    const huge = bow({ x: 4000, y: 0 });
    expect(short).toBeGreaterThan(1);
    expect(long).toBeGreaterThan(short);
    // At most half the control point's offset (a quadratic peaks at half), plus the overshoot.
    expect(long).toBeLessThanOrEqual(0.1 * 400 * 0.5 + 6);
    expect(huge).toBeLessThanOrEqual(48 * 0.5 + 6 + 0.01);
  });

  it("arcs upward going right and going left", () => {
    const right = planMotion({ x: 0, y: 200 }, { x: 400, y: 200 });
    const left = planMotion({ x: 400, y: 200 }, { x: 0, y: 200 });
    const mid = (p: MotionPlan) => p.keyframes[Math.floor(p.keyframes.length / 2)]!;
    expect(mid(right).y).toBeLessThan(200);
    expect(mid(left).y).toBeLessThan(200);
  });

  it("overshoots long moves by a few pixels and settles back", () => {
    const plan = planMotion({ x: 0, y: 100 }, { x: 500, y: 100 });
    const beforeEnd = plan.keyframes[plan.keyframes.length - 2]!;
    expect(beforeEnd.offset).toBeLessThan(1);
    expect(beforeEnd.x).toBeGreaterThan(500);
    expect(beforeEnd.x - 500).toBeLessThanOrEqual(6);
    // Every point stays within the overshoot of the target's far side.
    expect(Math.max(...plan.keyframes.map((k) => k.x))).toBeLessThanOrEqual(506);
  });

  it("doesn't overshoot short moves", () => {
    const plan = planMotion({ x: 0, y: 0 }, { x: 30, y: 0 });
    expect(Math.max(...plan.keyframes.map((k) => k.x))).toBeLessThanOrEqual(30);
  });

  it("tilts toward horizontal travel, slightly, and not at rest", () => {
    const right = planMotion({ x: 0, y: 300 }, { x: 600, y: 300 });
    const left = planMotion({ x: 600, y: 300 }, { x: 0, y: 300 });
    const down = planMotion({ x: 300, y: 0 }, { x: 300, y: 600 });
    const peak = (p: MotionPlan) => p.keyframes.reduce((m, k) => (Math.abs(k.angle) > Math.abs(m) ? k.angle : m), 0);
    expect(peak(right)).toBeGreaterThan(MAX_TILT * 0.8);
    expect(peak(right)).toBeLessThanOrEqual(MAX_TILT);
    expect(peak(left)).toBeLessThan(-MAX_TILT * 0.8);
    expect(Math.abs(peak(down))).toBeLessThan(MAX_TILT * 0.25);
    expect(right.keyframes[0]!.angle).toBe(0);
    expect(last(right).angle).toBe(0);
  });

  it("moves monotonically toward the target along a straight-ish axis", () => {
    const plan = planMotion({ x: 0, y: 0 }, { x: 0, y: 400 });
    const ys = plan.keyframes.slice(0, -1).map((k) => k.y);
    for (let i = 1; i < ys.length; i++) expect(ys[i]!).toBeGreaterThanOrEqual(ys[i - 1]!);
  });
});
