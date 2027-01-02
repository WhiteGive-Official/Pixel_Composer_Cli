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
  {
    name: "sunbreak_clouds",
    path: "presets/sunbreak_clouds.json",
    loop: true,
    summary: "Ultrawide emerald sunbreak pixel-art landscape with cloud-occluded sun, volumetric god rays, screentone-dithered cumulus walls, mirror sea reflection, bloom, and chromatic aberration.",
    tags: ["landscape", "scenery", "sunbreak", "clouds", "cumulus", "godrays", "dither", "water", "reflection", "seascape", "fullframe", "loop", "风景", "风景画", "云海", "丁达尔", "逆光", "海面", "倒影", "抖动", "循环"],
  },
  {
    name: "alpine_lake",
    path: "presets/alpine_lake.json",
    loop: true,
    summary: "Dusk alpine mountain lake landscape with layered parallax ridges, rim-lit peaks, occluded sunset rays, dithered twilight sky, mirror lake ripples, and optical bloom.",
    tags: ["landscape", "scenery", "mountain", "ridge", "alpine", "lake", "sunset", "dusk", "reflection", "fullframe", "loop", "风景", "风景画", "山脉", "湖泊", "日落", "晚霞", "倒影", "循环"],
  },
  {
    name: "moonlit_coast",
    path: "presets/moonlit_coast.json",
    loop: true,
    summary: "Moonlit misty coast pixel-art landscape with starry night sky, cloud-occluded silver moonbeams, rim-lit coastal cliffs, hatch-dithered shadows, and shimmering ocean reflection.",
    tags: ["landscape", "scenery", "moon", "night", "coast", "cliff", "ocean", "stars", "mist", "reflection", "fullframe", "loop", "风景", "风景画", "月夜", "海岸", "星空", "倒影", "迷雾", "循环"],
  },
  {
    name: "granite_valley",
    path: "presets/granite_valley.json",
    loop: true,
    summary: "Painterly daylight granite mesa and canyon valley with drifting golden-bellied floating clouds, autumn conifer shorelines, and glassy mirror lake reflection.",
    tags: ["landscape", "scenery", "granite", "mesa", "canyon", "mountain", "clouds", "forest", "pine", "lake", "reflection", "painterly", "fullframe", "loop", "风景", "风景画", "峡谷", "花岗岩", "浮云", "松林", "镜面湖", "手绘", "循环"],
  },
  {
    name: "pastel_dusk_lake",
    path: "presets/pastel_dusk_lake.json",
    loop: true,
    summary: "Serene pastel rose-peach sunset lake with stepped-halo sun, swept diagonal cloud ribbons, broad alpine peaks, mixed autumn lakeside foliage, and glassy water reflection.",
    tags: ["landscape", "scenery", "pastel", "sunset", "pink", "sun", "clouds", "ribbon", "alpine", "lake", "autumn", "trees", "reflection", "painterly", "fullframe", "loop", "风景", "风景画", "粉紫", "晚霞", "日落", "湖泊", "秋林", "镜面", "手绘", "循环"],
  },
  {
    name: "starry_fjord",
    path: "presets/starry_fjord.json",
    loop: true,
    summary: "Crisp starry alpine fjord night with scanline-striped cobalt sky, dotted cross stars, stepped-halo crescent moon, snow-capped peaks, dark pine shoreline, and glassy fjord reflection.",
    tags: ["landscape", "scenery", "night", "fjord", "moon", "crescent", "stars", "snow", "alpine", "pine", "lake", "reflection", "painterly", "fullframe", "loop", "风景", "风景画", "星夜", "峡湾", "弯月", "雪山", "星空", "倒影", "手绘", "循环"],
  },
  {
    name: "arcane_vortex",
    path: "presets/arcane_vortex.json",
    loop: true,
    summary: "Transparent looping arcane vortex sigil combining gradient-warped caustics wrapped through polar spiral coordinates, concentric glyph rings, and selective pixel outlining.",
    tags: ["arcane", "vortex", "magic", "polar", "caustics", "spiral", "sigil", "sprite", "transparent", "loop", "奥术", "漩涡", "魔法阵", "极坐标", "焦散", "透明", "循环"],
  },
  {
    name: "rune_relic",
    path: "presets/rune_relic.json",
    loop: true,
    summary: "Floating faux-3D pixel rune relic using CleanEdge rotation, sine-driven levitation, posterized 2D normal lighting, 2D pixel extrusion, selective outline, and wiggling motes.",
    tags: ["rune", "relic", "extrude", "3d", "normallight", "cleanedge", "magic", "item", "sprite", "transparent", "loop", "符文", "遗物", "伪3D", "挤出", "法线光照", "悬浮", "透明", "循环"],
  },
  {
    name: "sunset_lighthouse",
    path: "presets/sunset_lighthouse.json",
    loop: true,
    summary: "Painterly ocean sunset seascape with monumental parted storm clouds, glowing golden undersides, rocky coastal lighthouse island with keeper's cottage, gliding boat with foam wake, and glassy ocean reflection.",
    tags: ["landscape", "scenery", "seascape", "ocean", "sunset", "lighthouse", "clouds", "storm", "boat", "island", "reflection", "painterly", "fullframe", "loop", "风景", "风景画", "海面", "夕阳", "日落", "灯塔", "风暴云", "小船", "倒影", "手绘", "循环"],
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
