export type EasingName = "linear" | "step" | "easeIn" | "easeOut" | "easeInOut";

export const EASING_NAMES: readonly EasingName[] = Object.freeze([
  "linear",
  "step",
  "easeIn",
  "easeOut",
  "easeInOut",
]);

const EASING_SET = new Set<string>(EASING_NAMES);
const KEYFRAME_KEYS = new Set(["frame", "value", "easing"]);
const TRACK_KEYS = new Set(["keyframes", "loop"]);

export interface Keyframe {
  readonly frame: number;
  readonly value: number;
  readonly easing: EasingName;
}

export interface NumberTrack {
  readonly kind: "animated";
  readonly keyframes: readonly Keyframe[];
  readonly loop: boolean;
  readonly period: number;
}

export interface StaticNumber {
  readonly kind: "static";
  readonly value: number;
}

export type NumberParam = StaticNumber | NumberTrack;

export interface TrackConstraints {
  readonly frames: number;
  readonly min: number;
  readonly max: number;
  readonly path: string;
}

export class AnimationValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid animation: ${issues.join("; ")}`);
    this.name = "AnimationValidationError";
    this.issues = [...issues];
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isTrackObject(value: unknown): boolean {
  return isPlainObject(value) && Object.hasOwn(value, "keyframes");
}

export function applyEasing(easing: EasingName, u: number): number {
  const t = u <= 0 ? 0 : u >= 1 ? 1 : u;
  switch (easing) {
    case "linear":
      return t;
    case "step":
      return 0;
    case "easeIn":
      return t * t;
    case "easeOut":
      return 1 - (1 - t) * (1 - t);
    case "easeInOut":
      return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }
}

export function parseNumberTrack(
  value: unknown,
  constraints: TrackConstraints,
): NumberTrack {
  const { frames, min, max, path } = constraints;
  const issues: string[] = [];

  if (!isPlainObject(value)) {
    throw new AnimationValidationError([
      `${path} must be an object with a "keyframes" array`,
    ]);
  }

  for (const key of Object.keys(value)) {
    if (!TRACK_KEYS.has(key)) {
      issues.push(`${path}.${key} is an unknown field`);
    }
  }

  if (!Object.hasOwn(value, "keyframes")) {
    issues.push(`${path}.keyframes is required`);
    throw new AnimationValidationError(issues);
  }

  let loop = false;
  if (Object.hasOwn(value, "loop")) {
    if (typeof value.loop !== "boolean") {
      issues.push(
        `${path}.loop must be a boolean (got ${JSON.stringify(value.loop)})`,
      );
    } else {
      loop = value.loop;
    }
  }

  const rawFrames = value.keyframes;
  if (!Array.isArray(rawFrames)) {
    issues.push(`${path}.keyframes must be an array`);
    throw new AnimationValidationError(issues);
  }
  if (rawFrames.length === 0) {
    issues.push(`${path}.keyframes must contain at least 1 keyframe`);
    throw new AnimationValidationError(issues);
  }

  const parsed: Keyframe[] = [];
  let prevFrame = -1;

  for (let i = 0; i < rawFrames.length; i++) {
    const kfPath = `${path}.keyframes[${i}]`;
    const rawKf = rawFrames[i];
    if (!isPlainObject(rawKf)) {
      issues.push(`${kfPath} must be an object`);
      continue;
    }

    for (const key of Object.keys(rawKf)) {
      if (!KEYFRAME_KEYS.has(key)) {
        issues.push(`${kfPath}.${key} is an unknown field`);
      }
    }

    let frame: number | undefined;
    if (!Object.hasOwn(rawKf, "frame")) {
      issues.push(`${kfPath}.frame is required`);
    } else if (
      typeof rawKf.frame !== "number" ||
      !Number.isFinite(rawKf.frame) ||
      !Number.isInteger(rawKf.frame)
    ) {
      issues.push(`${kfPath}.frame must be an integer`);
    } else if (rawKf.frame < 0 || rawKf.frame >= frames) {
      issues.push(
        `${kfPath}.frame (${rawKf.frame}) must be between 0 and ${frames - 1}`,
      );
    } else if (rawKf.frame <= prevFrame) {
      issues.push(
        `${kfPath}.frame (${rawKf.frame}) must be strictly greater than previous frame (${prevFrame})`,
      );
    } else {
      frame = rawKf.frame;
      prevFrame = rawKf.frame;
    }

    let val: number | undefined;
    if (!Object.hasOwn(rawKf, "value")) {
      issues.push(`${kfPath}.value is required`);
    } else if (typeof rawKf.value !== "number" || !Number.isFinite(rawKf.value)) {
      issues.push(`${kfPath}.value must be a finite number`);
    } else if (rawKf.value < min || rawKf.value > max) {
      issues.push(
        `${kfPath}.value (${rawKf.value}) must be between ${min} and ${max}`,
      );
    } else {
      val = rawKf.value;
    }

    let easing: EasingName = "linear";
    if (Object.hasOwn(rawKf, "easing")) {
      if (typeof rawKf.easing !== "string" || !EASING_SET.has(rawKf.easing)) {
        issues.push(
          `${kfPath}.easing must be one of ${EASING_NAMES.join(", ")} (got ${JSON.stringify(rawKf.easing)})`,
        );
      } else {
        easing = rawKf.easing as EasingName;
      }
    }

    if (frame !== undefined && val !== undefined) {
      parsed.push(Object.freeze({ frame, value: val, easing }));
    }
  }

  if (issues.length > 0) {
    throw new AnimationValidationError(issues);
  }

  return Object.freeze({
    kind: "animated",
    keyframes: Object.freeze(parsed),
    loop,
    period: frames,
  });
}

export function parseAnimatableNumber(
  value: unknown,
  constraints: TrackConstraints,
): NumberParam {
  const { min, max, path } = constraints;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new AnimationValidationError([`${path} must be a finite number`]);
    }
    if (value < min || value > max) {
      throw new AnimationValidationError([
        `${path} (${value}) must be between ${min} and ${max}`,
      ]);
    }
    return Object.freeze({ kind: "static", value });
  }
  if (isPlainObject(value)) {
    return parseNumberTrack(value, constraints);
  }
  throw new AnimationValidationError([
    `${path} must be a finite number in [${min}, ${max}] or a keyframes track object`,
  ]);
}

export function sampleNumberTrack(track: NumberTrack, frame: number): number {
  const kfs = track.keyframes;
  const first = kfs[0];
  if (!first) {
    throw new RangeError("Cannot sample empty keyframe track");
  }
  if (kfs.length === 1) {
    return first.value;
  }

  const last = kfs[kfs.length - 1]!;
  let sampleFrame = frame;

  if (track.loop) {
    const period = track.period;
    if (!Number.isFinite(period) || period <= 0) {
      throw new RangeError(`Invalid loop period (${period}) on keyframe track`);
    }
    const mod = ((frame % period) + period) % period;
    sampleFrame = mod === 0 ? 0 : mod;

    if (sampleFrame < first.frame || sampleFrame > last.frame) {
      const span = first.frame + period - last.frame;
      const elapsed =
        sampleFrame > last.frame
          ? sampleFrame - last.frame
          : sampleFrame + period - last.frame;
      const u = elapsed / span;
      const e = applyEasing(last.easing, u);
      return last.value + (first.value - last.value) * e;
    }
  } else {
    if (sampleFrame <= first.frame) {
      return first.value;
    }
    if (sampleFrame >= last.frame) {
      return last.value;
    }
  }

  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    if (sampleFrame === a.frame) return a.value;
    if (sampleFrame === b.frame) return b.value;
    if (sampleFrame > a.frame && sampleFrame < b.frame) {
      const u = (sampleFrame - a.frame) / (b.frame - a.frame);
      const e = applyEasing(a.easing, u);
      return a.value + (b.value - a.value) * e;
    }
  }

  return last.value;
}

export function sampleNumberParam(param: NumberParam, frame: number): number {
  if (param.kind === "static") {
    return param.value;
  }
  return sampleNumberTrack(param, frame);
}
