import fs from "node:fs";
import path from "node:path";
import { BUILTIN_PRESETS_DIR } from "./security.ts";

export interface PresetMeta {
  readonly name: string;
  readonly path: string;
  readonly loop: boolean;
  readonly summary: string;
  readonly tags: readonly string[];
}

export const PRESET_CATALOG: readonly PresetMeta[] = Object.freeze([
  {
    name: "fire",
    path: "presets/fire.json",
    loop: true,
    summary: "Looping warm flame with curling tongues and rising embers.",
    tags: ["fire", "flame", "ember", "warm", "loop", "火焰", "火", "火星", "燃烧", "循环"],
  },
  {
    name: "smoke",
    path: "presets/smoke.json",
    loop: false,
    summary: "Cool billowing smoke puff expanding and dissolving upward.",
    tags: ["smoke", "cloud", "fog", "dissolve", "cool", "烟雾", "烟", "云", "消散"],
  },
  {
    name: "lightning",
    path: "presets/lightning.json",
    loop: false,
    summary: "Sharp blue-white branching lightning bolt with flash and afterglow.",
    tags: ["lightning", "thunder", "bolt", "electric", "arc", "闪电", "雷电", "电弧", "雷"],
  },
  {
    name: "explosion",
    path: "presets/explosion.json",
    loop: false,
    summary: "Dense fireball blast with turbulent core and falling gravity debris.",
    tags: ["explosion", "blast", "bomb", "debris", "fireball", "爆炸", "爆裂", "碎片", "火球"],
  },
  {
    name: "slash",
    path: "presets/slash.json",
    loop: false,
    summary: "Sweeping tapered crescent sword slash with glowing blade edge.",
    tags: ["slash", "sword", "blade", "arc", "attack", "刀光", "剑气", "斩击", "挥砍", "弧线"],
  },
  {
    name: "portal",
    path: "presets/portal.json",
    loop: true,
    summary: "Looping violet arcane portal ring with rotating vortex texture and motes.",
    tags: ["portal", "vortex", "magic", "purple", "ring", "loop", "传送门", "漩涡", "魔法阵", "紫色", "循环"],
  },
]);

export function listPresets(): readonly PresetMeta[] {
  return PRESET_CATALOG;
}

export function getPresetMeta(name: string): PresetMeta | undefined {
  return PRESET_CATALOG.find((p) => p.name === name);
}

export function searchPresets(options?: {
  readonly query?: string;
  readonly loop?: boolean;
}): readonly PresetMeta[] {
  const q = options?.query?.trim().toLowerCase() ?? "";
  const loopFilter = options?.loop;

  return PRESET_CATALOG.filter((preset) => {
    if (loopFilter !== undefined && preset.loop !== loopFilter) {
      return false;
    }
    if (!q) {
      return true;
    }
    const haystack = [preset.name, preset.summary, ...preset.tags]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function getPresetFilePath(name: string): string {
  const meta = getPresetMeta(name);
  if (!meta) {
    const valid = PRESET_CATALOG.map((p) => p.name).join(", ");
    throw new Error(`Unknown preset "${name}". Available presets: ${valid}`);
  }
  return path.join(BUILTIN_PRESETS_DIR, `${meta.name}.json`);
}

export function loadRawPreset(name: string): {
  readonly meta: PresetMeta;
  readonly filePath: string;
  readonly raw: Record<string, unknown>;
} {
  const meta = getPresetMeta(name);
  if (!meta) {
    const valid = PRESET_CATALOG.map((p) => p.name).join(", ");
    throw new Error(`Unknown preset "${name}". Available presets: ${valid}`);
  }
  const filePath = path.join(BUILTIN_PRESETS_DIR, `${meta.name}.json`);
  const text = fs.readFileSync(filePath, "utf8");
  const raw = JSON.parse(text) as Record<string, unknown>;
  return { meta, filePath, raw };
}
