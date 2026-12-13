// How the agent pointer travels from one point to the next. Pure math, no
// DOM: the overlay turns a plan into Web Animations keyframes.
//
//   - duration grows with the log of the distance (Fitts-like): about 120 ms
//     for a short hop, capped at 400 ms across the screen; a move of a pixel
//     or two is instant
//   - the path is a quadratic curve that bows sideways by a share of the
//     distance (capped), so long moves arc gently instead of sliding
//   - speed follows a minimum-jerk profile (smooth start, smooth stop)
//   - longer moves overshoot the target by a few pixels and settle back
//   - the arrow tilts a little in the direction of travel, upright at rest
//   - reduced motion: no travel at all, the pointer jumps

export interface Point {
  x: number;
  y: number;
}

export interface MotionKeyframe {
  /** 0..1 along the animation's duration. */
  offset: number;
  x: number;
  y: number;
  /** Tilt in degrees; positive leans right. */
  angle: number;
}

export interface MotionPlan {
  /** Milliseconds; 0 means jump straight to the target. */
  duration: number;
  /** First keyframe is `from`, last is exactly `to` and upright. */
  keyframes: MotionKeyframe[];
}

export interface MotionOptions {
  /** prefers-reduced-motion: jump instead of travelling. */
  reducedMotion?: boolean;
}

/** Moves shorter than this (CSS px) jump. */
export const INSTANT_DISTANCE = 3;
export const MIN_DURATION_MS = 120;
export const MAX_DURATION_MS = 400;
/** The curve bows sideways by this share of the distance... */
const BEND_RATIO = 0.1;
/** ...but never more than this (px). */
const MAX_BEND = 48;
/** Overshoot only moves at least this long (px). */
const OVERSHOOT_MIN_DISTANCE = 60;
/** Overshoot by this share of the distance, capped (px). */
const OVERSHOOT_RATIO = 0.02;
const MAX_OVERSHOOT = 6;
/** Share of the duration spent travelling; the rest settles the overshoot. */
const TRAVEL_SHARE = 0.82;
/** Largest tilt (degrees), reached on long horizontal moves at peak speed. */
export const MAX_TILT = 10;
/** Travel samples; Web Animations interpolates linearly between them. */
const SAMPLES = 12;

/**
 * Time for a move of `distance` CSS px: 120 ms at 48 px, +120 ms per
 * doubling beyond that, at most 400 ms; a few px take a few dozen ms.
 */
export function motionDuration(distance: number): number {
  if (!Number.isFinite(distance) || distance < INSTANT_DISTANCE) return 0;
  return Math.round(Math.min(MAX_DURATION_MS, MIN_DURATION_MS * Math.log2(1 + distance / 48)));
}

/** Minimum-jerk position profile: 0 -> 1 with zero speed and acceleration at both ends. */
export function minimumJerk(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return u * u * u * (10 - 15 * u + 6 * u * u);
}

/** Its derivative, 0 at both ends, peaking at 1.875 at t = 0.5. */
function minimumJerkSpeed(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return 30 * u * u * (1 - u) * (1 - u);
}

const round = (n: number) => Math.round(n * 100) / 100;

export function planMotion(from: Point, to: Point, options: MotionOptions = {}): MotionPlan {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  const duration = options.reducedMotion ? 0 : motionDuration(distance);
  const end: MotionKeyframe = { offset: 1, x: round(to.x), y: round(to.y), angle: 0 };
  if (duration === 0) return { duration: 0, keyframes: [{ ...end, offset: 0 }, end] };

  const ux = dx / distance;
  const uy = dy / distance;
  // Bow to the left of travel going right and vice versa, so a horizontal
  // move arcs upward like a wrist turning; vertical moves bow outward.
  const side = dx >= 0 ? -1 : 1;
  const bend = Math.min(MAX_BEND, distance * BEND_RATIO) * side;
  // Perpendicular to the travel direction.
  const control = { x: from.x + dx / 2 - uy * bend, y: from.y + dy / 2 + ux * bend };

  const overshoot = distance >= OVERSHOOT_MIN_DISTANCE ? Math.min(MAX_OVERSHOOT, distance * OVERSHOOT_RATIO) : 0;
  // Overshoot along the curve's direction on arrival (target minus control point).
  const ex = to.x - control.x;
  const ey = to.y - control.y;
  const el = Math.hypot(ex, ey) || 1;
  const past = { x: to.x + (ex / el) * overshoot, y: to.y + (ey / el) * overshoot };
  const travelEnd = overshoot > 0 ? past : to;
  const travelShare = overshoot > 0 ? TRAVEL_SHARE : 1;

  // Tilt scales with how horizontal the move is and how long it is.
  const tiltScale = (MAX_TILT * Math.min(1, distance / 300)) / 1.875;
  const keyframes: MotionKeyframe[] = [];
  for (let i = 0; i <= SAMPLES; i++) {
    const t = i / SAMPLES;
    const s = minimumJerk(t);
    // Quadratic Bézier from -> control -> travelEnd at parameter s.
    const a = (1 - s) * (1 - s);
    const b = 2 * (1 - s) * s;
    const c = s * s;
    const x = a * from.x + b * control.x + c * travelEnd.x;
    const y = a * from.y + b * control.y + c * travelEnd.y;
    // Tangent direction at s, for the tilt.
    const tx = 2 * (1 - s) * (control.x - from.x) + 2 * s * (travelEnd.x - control.x);
    const ty = 2 * (1 - s) * (control.y - from.y) + 2 * s * (travelEnd.y - control.y);
    const horizontal = tx / (Math.hypot(tx, ty) || 1);
    const angle = tiltScale * minimumJerkSpeed(t) * horizontal;
    keyframes.push({ offset: round(t * travelShare), x: round(x), y: round(y), angle: round(angle) + 0 });
  }
  if (overshoot > 0) keyframes.push(end);
  else keyframes[keyframes.length - 1] = end;
  return { duration, keyframes };
}
