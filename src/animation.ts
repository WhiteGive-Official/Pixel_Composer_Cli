export type EasingName =
  | "linear"
  | "step"
  | "smoothstep"
  | "easeIn"
  | "easeOut"
  | "easeInOut"
  | "cubicIn"
  | "cubicOut"
  | "cubicInOut"
  | "backIn"
  | "backOut"
  | "backInOut"
  | "bounceOut"
  | "elasticOut";

export const EASING_NAMES: readonly EasingName[] = Object.freeze([
  "linear",
  "step",
  "smoothstep",
  "easeIn",
  "easeOut",
  "easeInOut",
  "cubicIn",
  "cubicOut",
  "cubicInOut",
  "backIn",
  "backOut",
  "backInOut",
  "bounceOut",
  "elasticOut",
]);

export type LoopMode = "hold" | "wrap" | "loop" | "pingpong";

export const LOOP_MODES: readonly LoopMode[] = Object.freeze([
  "hold",
  "wrap",
  "loop",
  "pingpong",
]);

const EASING_SET = new Set<string>(EASING_NAMES);
const LOOP_MODE_SET = new Set<string>(LOOP_MODES);
const KEYFRAME_KEYS = new Set(["frame", "value", "easing"]);
const TRACK_KEYS = new Set(["keyframes", "loop", "loopMode", "driver"]);

const SINE_DRIVER_KEYS = new Set(["kind", "amplitude", "cycles", "phase"]);
const WIGGLE_DRIVER_KEYS = new Set(["kind", "amplitude", "frequency", "octaves", "seed", "loop"]);
const SNAP_DRIVER_KEYS = new Set(["kind", "step"]);

export interface Keyframe {
  readonly frame: number;
  readonly value: number;
  readonly easing: EasingName;
}

export interface SineDriver {
  readonly kind: "sine";
  readonly amplitude: number;
  readonly cycles: number;
  readonly phase: number;
}

export interface WiggleDriver {
  readonly kind: "wiggle";
  readonly amplitude: number;
  readonly frequency: number;
  readonly octaves: number;
  readonly seed: number;
  readonly loop: boolean;
}

export interface SnapDriver {
  readonly kind: "snap";
  readonly step: number;
}

export type TrackDriver = SineDriver | WiggleDriver | SnapDriver;

export interface NumberTrack {
  readonly kind: "animated";
  readonly keyframes: readonly Keyframe[];
  readonly loop: boolean;
  readonly loopMode: LoopMode;
  readonly period: number;
  readonly min?: number;
  readonly max?: number;
  readonly driver?: TrackDriver;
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

const TAU = Math.PI * 2;
const BACK_C1 = 1.70158;
const BACK_C2 = BACK_C1 * 1.525;
const BACK_C3 = BACK_C1 + 1;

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

function posMod(value: number, mod: number): number {
  const r = value % mod;
  return r < 0 ? r + mod : r === 0 ? 0 : r;
}

function bounceOutCurve(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) {
    return n1 * t * t;
  }
  if (t < 2 / d1) {
    const u = t - 1.5 / d1;
    return n1 * u * u + 0.75;
  }
  if (t < 2.5 / d1) {
    const u = t - 2.25 / d1;
    return n1 * u * u + 0.9375;
  }
  const u = t - 2.625 / d1;
  return n1 * u * u + 0.984375;
}

export function applyEasing(easing: EasingName, u: number): number {
  const t = u <= 0 ? 0 : u >= 1 ? 1 : u;
  switch (easing) {
    case "linear":
      return t;
    case "step":
      return 0;
    case "smoothstep":
      return t * t * (3 - 2 * t);
    case "easeIn":
      return t * t;
    case "easeOut":
      return 1 - (1 - t) * (1 - t);
    case "easeInOut":
      return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    case "cubicIn":
      return t * t * t;
    case "cubicOut":
      return 1 - Math.pow(1 - t, 3);
    case "cubicInOut":
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    case "backIn":
      return BACK_C3 * t * t * t - BACK_C1 * t * t;
    case "backOut":
      return 1 + BACK_C3 * Math.pow(t - 1, 3) + BACK_C1 * Math.pow(t - 1, 2);
    case "backInOut":
      return t < 0.5
        ? (Math.pow(2 * t, 2) * ((BACK_C2 + 1) * 2 * t - BACK_C2)) / 2
        : (Math.pow(2 * t - 2, 2) * ((BACK_C2 + 1) * (t * 2 - 2) + BACK_C2) + 2) / 2;
    case "bounceOut":
      return bounceOutCurve(t);
    case "elasticOut":
      return t === 0
        ? 0
        : t === 1
          ? 1
          : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
  }
}

function hash1D(ix: number, seed: number): number {
  let h = seed >>> 0;
  h ^= Math.imul(ix | 0, 374_761_393);
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177);
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
}

function sampleWiggle1D(
  x: number,
  periodCells: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 1;
  let ampSum = 0;
  let freq = 1;

  for (let oct = 0; oct < octaves; oct++) {
    const sx = x * freq;
    const ix = Math.floor(sx);
    const fx = sx - ix;
    const s = fx * fx * (3 - 2 * fx);
    const p = periodCells > 0 ? Math.max(1, Math.round(periodCells * freq)) : 0;
    const x0 = p > 0 ? posMod(ix, p) : ix;
    const x1 = p > 0 ? posMod(ix + 1, p) : ix + 1;
    const octSeed = (seed + Math.imul(oct + 1, 0x9e3779b1)) >>> 0;
    const v0 = hash1D(x0, octSeed);
    const v1 = hash1D(x1, octSeed);
    sum += (v0 + (v1 - v0) * s) * amp;
    ampSum += amp;
    amp *= 0.5;
    freq *= 2;
  }

  const norm = ampSum > 0 ? sum / ampSum : 0.5;
  return norm * 2 - 1;
}

function parseTrackDriver(
  rawDriver: unknown,
  driverPath: string,
  spanLimit: number,
  issues: string[],
): TrackDriver | undefined {
  if (!isPlainObject(rawDriver)) {
    issues.push(`${driverPath} must be an object with kind "sine", "wiggle", or "snap"`);
    return undefined;
  }
  const kind = rawDriver.kind;
  if (kind !== "sine" && kind !== "wiggle" && kind !== "snap") {
    issues.push(
      `${driverPath}.kind must be one of sine, wiggle, snap (got ${JSON.stringify(kind)})`,
    );
    return undefined;
  }

  if (kind === "sine") {
    for (const k of Object.keys(rawDriver)) {
      if (!SINE_DRIVER_KEYS.has(k)) {
        issues.push(`${driverPath}.${k} is an unknown field on sine driver`);
      }
    }
    const amp = rawDriver.amplitude;
    if (typeof amp !== "number" || !Number.isFinite(amp) || Math.abs(amp) > spanLimit) {
      issues.push(
        `${driverPath}.amplitude must be a finite number with |amplitude| <= ${spanLimit}`,
      );
      return undefined;
    }
    let cycles = 1;
    if (Object.hasOwn(rawDriver, "cycles")) {
      const rawC = rawDriver.cycles;
      if (typeof rawC !== "number" || !Number.isFinite(rawC) || rawC <= 0 || rawC > 64) {
        issues.push(`${driverPath}.cycles must be a finite number in (0, 64]`);
        return undefined;
      }
      cycles = rawC;
    }
    let phase = 0;
    if (Object.hasOwn(rawDriver, "phase")) {
      const rawP = rawDriver.phase;
      if (typeof rawP !== "number" || !Number.isFinite(rawP) || rawP < -16 || rawP > 16) {
        issues.push(`${driverPath}.phase must be a finite number in [-16, 16]`);
        return undefined;
      }
      phase = rawP;
    }
    return Object.freeze({ kind: "sine", amplitude: amp, cycles, phase });
  }

  if (kind === "wiggle") {
    for (const k of Object.keys(rawDriver)) {
      if (!WIGGLE_DRIVER_KEYS.has(k)) {
        issues.push(`${driverPath}.${k} is an unknown field on wiggle driver`);
      }
    }
    const amp = rawDriver.amplitude;
    if (typeof amp !== "number" || !Number.isFinite(amp) || amp < 0 || amp > spanLimit) {
      issues.push(
        `${driverPath}.amplitude must be a finite number between 0 and ${spanLimit}`,
      );
      return undefined;
    }
    let frequency = 4;
    if (Object.hasOwn(rawDriver, "frequency")) {
      const rawF = rawDriver.frequency;
      if (typeof rawF !== "number" || !Number.isFinite(rawF) || rawF <= 0 || rawF > 64) {
        issues.push(`${driverPath}.frequency must be a finite number in (0, 64]`);
        return undefined;
      }
      frequency = rawF;
    }
    let octaves = 2;
    if (Object.hasOwn(rawDriver, "octaves")) {
      const rawO = rawDriver.octaves;
      if (typeof rawO !== "number" || !Number.isInteger(rawO) || rawO < 1 || rawO > 4) {
        issues.push(`${driverPath}.octaves must be an integer between 1 and 4`);
        return undefined;
      }
      octaves = rawO;
    }
    let seed = 1;
    if (Object.hasOwn(rawDriver, "seed")) {
      const rawS = rawDriver.seed;
      if (
        typeof rawS !== "number" ||
        !Number.isInteger(rawS) ||
        rawS < 0 ||
        rawS > 2_147_483_647
      ) {
        issues.push(`${driverPath}.seed must be an integer between 0 and 2147483647`);
        return undefined;
      }
      seed = rawS;
    }
    let loop = true;
    if (Object.hasOwn(rawDriver, "loop")) {
      if (typeof rawDriver.loop !== "boolean") {
        issues.push(`${driverPath}.loop must be a boolean`);
        return undefined;
      }
      loop = rawDriver.loop;
    }
    return Object.freeze({ kind: "wiggle", amplitude: amp, frequency, octaves, seed, loop });
  }

  // kind === "snap"
  for (const k of Object.keys(rawDriver)) {
    if (!SNAP_DRIVER_KEYS.has(k)) {
      issues.push(`${driverPath}.${k} is an unknown field on snap driver`);
    }
  }
  const step = rawDriver.step;
  if (typeof step !== "number" || !Number.isFinite(step) || step <= 0 || step > spanLimit) {
    issues.push(`${driverPath}.step must be a finite number in (0, ${spanLimit}]`);
    return undefined;
  }
  return Object.freeze({ kind: "snap", step });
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

  let explicitLoop: boolean | undefined;
  if (Object.hasOwn(value, "loop")) {
    if (typeof value.loop !== "boolean") {
      issues.push(
        `${path}.loop must be a boolean (got ${JSON.stringify(value.loop)})`,
      );
    } else {
      explicitLoop = value.loop;
    }
  }

  let explicitLoopMode: LoopMode | undefined;
  if (Object.hasOwn(value, "loopMode")) {
    if (typeof value.loopMode !== "string" || !LOOP_MODE_SET.has(value.loopMode)) {
      issues.push(
        `${path}.loopMode must be one of ${LOOP_MODES.join(", ")} (got ${JSON.stringify(value.loopMode)})`,
      );
    } else {
      explicitLoopMode = value.loopMode as LoopMode;
    }
  }

  if (explicitLoop !== undefined && explicitLoopMode !== undefined) {
    if (
      (explicitLoop === false && explicitLoopMode !== "hold") ||
      (explicitLoop === true && explicitLoopMode === "hold")
    ) {
      issues.push(
        `${path} has conflicting loop (${explicitLoop}) and loopMode ("${explicitLoopMode}")`,
      );
    }
  }

  const loopMode: LoopMode =
    explicitLoopMode ?? (explicitLoop === true ? "wrap" : "hold");
  const loop = loopMode !== "hold";

  let driver: TrackDriver | undefined;
  if (Object.hasOwn(value, "driver") && value.driver !== undefined) {
    driver = parseTrackDriver(
      value.driver,
      `${path}.driver`,
      Math.max(1, max - min),
      issues,
    );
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
    loopMode,
    period: frames,
    min,
    max,
    ...(driver !== undefined ? { driver } : {}),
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

function clampTrackValue(value: number, track: NumberTrack): number {
  let out = value;
  if (track.min !== undefined && out < track.min) out = track.min;
  if (track.max !== undefined && out > track.max) out = track.max;
  return out;
}

function applyTrackDriver(
  baseValue: number,
  driver: TrackDriver | undefined,
  frame: number,
  period: number,
): number {
  if (!driver) return baseValue;
  const safePeriod = Math.max(1, period);

  if (driver.kind === "sine") {
    const phase = (frame / safePeriod) * driver.cycles + driver.phase;
    return baseValue + driver.amplitude * Math.sin(phase * TAU);
  }
  if (driver.kind === "wiggle") {
    const periodCells = driver.loop ? Math.max(1, Math.round(driver.frequency)) : 0;
    const x = driver.loop
      ? (frame / safePeriod) * periodCells
      : (frame / safePeriod) * driver.frequency;
    return baseValue + driver.amplitude * sampleWiggle1D(x, periodCells, driver.octaves, driver.seed);
  }
  // snap
  return Math.round(baseValue / driver.step) * driver.step;
}

function sampleBaseKeyframes(track: NumberTrack, frame: number): number {
  const kfs = track.keyframes;
  const first = kfs[0];
  if (!first) {
    throw new RangeError("Cannot sample empty keyframe track");
  }
  if (kfs.length === 1) {
    return first.value;
  }

  const last = kfs[kfs.length - 1]!;
  const mode: LoopMode = track.loopMode ?? (track.loop ? "wrap" : "hold");
  let sampleFrame = frame;

  if (mode === "wrap") {
    const period = track.period;
    if (!Number.isFinite(period) || period <= 0) {
      throw new RangeError(`Invalid loop period (${period}) on keyframe track`);
    }
    sampleFrame = posMod(frame, period);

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
  } else if (mode === "loop") {
    const span = last.frame - first.frame;
    if (span <= 0) return first.value;
    sampleFrame = first.frame + posMod(frame - first.frame, span);
  } else if (mode === "pingpong") {
    const span = last.frame - first.frame;
    if (span <= 0) return first.value;
    const cycle = span * 2;
    const phase = posMod(frame - first.frame, cycle);
    sampleFrame =
      phase <= span ? first.frame + phase : first.frame + (cycle - phase);
  } else {
    // hold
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

export function sampleNumberTrack(track: NumberTrack, frame: number): number {
  const base = sampleBaseKeyframes(track, frame);
  const driven = applyTrackDriver(base, track.driver, frame, track.period);
  return clampTrackValue(driven, track);
}

export function sampleNumberParam(param: NumberParam, frame: number): number {
  if (param.kind === "static") {
    return param.value;
  }
  return sampleNumberTrack(param, frame);
}
