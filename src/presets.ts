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
  {
    name: "cloudscape",
    path: "presets/cloudscape.json",
    loop: true,
    summary: "Full-frame landscape looping cloud sea with native posterize bands and layered highlights.",
    tags: ["cloudscape", "cloud", "sky", "background", "fullframe", "landscape", "loop", "云海", "云层", "天空", "背景", "满幅", "横幅", "循环"],
  },
  {
    name: "nebula",
    path: "presets/nebula.json",
    loop: true,
    summary: "Full-frame portrait looping deep-space nebula with cellular dust and twinkling stars.",
    tags: ["nebula", "space", "stars", "cosmos", "background", "fullframe", "portrait", "loop", "星云", "星空", "宇宙", "背景", "满幅", "竖幅", "循环"],
  },
  {
    name: "water_ripples",
    path: "presets/water_ripples.json",
    loop: true,
    summary: "Top-down looping water surface with cellular caustics and 5 staggered concentric ripples in 7 nodes.",
    tags: ["water", "ripples", "bubbles", "topdown", "surface", "background", "fullframe", "loop", "水面", "涟漪", "冒泡", "俯视", "满幅", "循环"],
  },
  {
    name: "aurora",
    path: "presets/aurora.json",
    loop: true,
    summary: "Full-frame landscape looping aurora curtains with displaced fractal noise and stars.",
    tags: ["aurora", "sky", "night", "northern", "background", "fullframe", "landscape", "loop", "极光", "夜空", "背景", "满幅", "横幅", "循环"],
  },
  {
    name: "rain",
    path: "presets/rain.json",
    loop: true,
    summary: "Full-frame landscape looping rain streaks with angled drops and ground splash ripples.",
    tags: ["rain", "weather", "storm", "drops", "splash", "background", "fullframe", "landscape", "loop", "雨幕", "下雨", "雨滴", "水花", "背景", "循环"],
  },
  {
    name: "shield",
    path: "presets/shield.json",
    loop: true,
    summary: "Transparent foreground looping energy shield dome with cellular mesh, pulsing rim, and glints.",
    tags: ["shield", "barrier", "energy", "magic", "sprite", "transparent", "loop", "护盾", "屏障", "能量罩", "透明", "循环"],
  },
  {
    name: "heal_motes",
    path: "presets/heal_motes.json",
    loop: true,
    summary: "Transparent side-view looping healing motes drifting upward with soft glow and twinkles.",
    tags: ["heal", "motes", "buff", "green", "sideview", "upward", "sprite", "transparent", "loop", "治疗", "光点", "治愈", "侧视", "上浮", "透明", "循环"],
  },
  {
    name: "hit_spark",
    path: "presets/hit_spark.json",
    loop: false,
    summary: "Transparent one-shot impact hit spark with cross slash flash, ring, and burst debris.",
    tags: ["hit", "spark", "impact", "flash", "combat", "oneshot", "sprite", "transparent", "命中", "火花", "打击", "受击", "透明", "一次性"],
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
