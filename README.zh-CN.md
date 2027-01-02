# PixelFX（面向 Agent 的像素特效节点引擎）

[English](README.md) | 简体中文

面向 AI Agent 设计的轻量级、确定性像素特效节点引擎——默认 CPU 执行，可选 `worker_threads` 多线程并行与可选 WebGPU 计算加速。

核心 CLI 完全基于 Node.js 24 + TypeScript 离线运行，仅强依赖两个纯 JavaScript 运行时包（`pngjs`、`omggif`），无需 GameMaker、浏览器、GPU 或任何外部 API。显式请求时可通过可选 `webgpu` 原生扩展加速 `paletteMap`、`paletteCycle` 与 `outline`。可选且独立安装的 **stdio MCP 服务**位于 [`mcp/`](mcp/)，可分发的 **Agent Skill** 位于 [`skills/pixelfx/SKILL.md`](skills/pixelfx/SKILL.md)。

## 环境要求

- Node.js `>= 24.0.0`
- npm

## 安装

```bash
# 基础 CLI 与引擎（仅 2 个核心运行时依赖：pngjs、omggif；可选 webgpu 用于 GPU 计算）
npm install

# 纯 CPU 精简安装（跳过约 131 MB 的可选 webgpu / Dawn 原生扩展）
npm install --omit=optional

# 可选：本地 stdio MCP 适配层（依赖独立隔离安装）
npm --prefix mcp install
```

## 多轮改图时节省 token

让助手复用同一个工作配方，按需读取节点，每次只改反馈涉及的部分。CLI 命令末尾加 `--compact` 即可缩短返回的 JSON。省略该参数仍返回完整数据。两种模式写入的图片和元数据相同。

```bash
# 第一次从预设创建工作副本
node src/cli.ts preset-copy cloudscape --out output/work/sky.json

# 忘记节点名时查索引，已知名称时直接读取相关节点
node src/cli.ts validate output/work/sky.json --nodes "*" --compact
node src/cli.ts validate output/work/sky.json --nodes cloud_noise,cloud_bands --compact

# 修改工作副本后按需检查循环，再导出
node src/cli.ts analyze output/work/sky.json --frames all --compact
node src/cli.ts render output/work/sky.json --out output/sky --compact
```

- `preview`、`analyze` 和 `render` 自带校验。已知节点时可直接编辑并渲染。精简模式保留循环状态和警告、成品路径及批处理错误，省去逐帧明细。调参用 `tune --compact` 获取改动和指标。
- MCP 启动参数加 `--compact` 可默认启用。单次调用传 `compact: true` 或 `compact: false` 切换。用 `recipePath` 复用配方，`pixelfx_validate` 可传 `nodeIds: ["cloud_noise"]` 或 `["*"]`。只需保存预览图时，给 `pixelfx_preview` 同时传 `outPath` 和 `includeImage: false`。
- 已经复制过 [pixelfx 技能](skills/pixelfx/) 的用户请更新整个技能目录。新版默认简短说明画面变化并附 GIF，按需再给参数、文件清单或复现命令。

**实测**　用 24 帧的 `presets/cloudscape.json` 对比 `list`、`describe fractalNoise`、`validate`、`preview`、`analyze` 和 `render`，六次 JSON 输出合计从 5,367 降至 845 token（减少 84.3%）。采用 `o200k_base` 分词，预览选 `--frames key --scale 1`，输出到 `output/compact-check/cloud/keys.png`，渲染目录为 `output/compact-check/cloud`。仅统计标准输出，实际对话开销还取决于模型、工具调用、图片和回复。

## CLI 工作流

所有命令执行成功时，均向 `stdout` 输出**且仅输出一个 JSON 对象**。执行失败时，返回非零退出码，`stdout` 保持为空，并向 `stderr` 输出可定位的错误原因。（例外：`batch` 部分失败时会返回非零退出码，**同时**在 `stdout` 输出可解析的逐项 JSON 报告，并在 `stderr` 输出简要汇总。）

```bash
# 能力发现（支持中英文关键词查询与循环筛选）
node src/cli.ts list
node src/cli.ts presets --query 火焰 --loop true
node src/cli.ts describe png

# 复制可编辑预设 JSON（未传 --overwrite 时拒绝覆盖已有文件）
node src/cli.ts preset-copy fire --out output/work/my_fire.json

# 校验配方与 PNG 素材（不渲染、不写盘）
node src/cli.ts validate examples/sword_glow.json

# 按需生成关键帧预览 PNG（首/中/末帧，最近邻放大）
node src/cli.ts preview examples/sword_glow.json --out output/work/sword_preview.png --frames key --scale 3

# 逐帧量化分析与整序列循环接缝诊断
node src/cli.ts analyze examples/loop_pulse.json --frames all

# 对单个静态数值参数做确定性自动调参（绝不覆盖关键帧）
node src/cli.ts tune <recipe.json> --node <id> --param <name> --target 0.28 --steps 9 --out output/work/tuned.json

# 生成可复现的变体配方（跨目录自动重写相对 PNG 路径）
node src/cli.ts variants presets/fire.json --spec examples/fire_variants.json --out output/work/variants

# 完整渲染输出（frames/*.png、spritesheet.png、preview.gif、metadata.json）
node src/cli.ts render examples/sword_glow.json --out output/p3/sword_glow

# 内联参数覆写（--seed、可重复 --set）、全序列联合包围盒裁剪（--trim）与整数倍无损放大（--scale）
node src/cli.ts render presets/hit_spark.json --out output/hit_2x --trim --scale 2 --seed 99 --set impact_ring.softness=0.1 --set sparks.count=12
node src/cli.ts preview presets/arcane_vortex.json --out output/work/vortex.png --set spiral_arms.twist=2.0

# CLI 版本与帮助（输出合法 JSON）
node src/cli.ts --version
node src/cli.ts --help

# 可选 CPU worker_threads 多线程并行（持久化 WorkerPool 复用，默认 1；小图自动保持串行）
node src/cli.ts render presets/nebula.json --out output/p53/nebula --workers 4
node src/cli.ts batch examples/batch_manifest.json --workers 4

# 可选 WebGPU 后端（默认 cpu | auto 不可用/失败自动回退 | webgpu 严格模式）
node src/cli.ts render examples/lava_cycle.json --out output/p54/lava --backend webgpu
node src/cli.ts batch examples/batch_manifest.json --backend auto

# 可复现性能基准脚本（区分纯渲染、PNG/GIF 编码、完整导出与 WebGPU 初始化/冷启动/热运行/读回）
node scripts/benchmark.ts --label local --repeats 3 --workers 1,2,4,8 --out output/p53/bench.json
node scripts/benchmark.ts --label p54 --repeats 5 --gpu-only --out output/p54/bench_gpu.json

# 可选：额外导出 Godot 4 与 Unity 6 多行精灵图集（支持 --atlas-extrude 1px 边像素挤出防渗色）
node src/cli.ts render presets/hit_spark.json --out output/hit_spark --engines godot4,unity6 --atlas-cols 4 --atlas-padding 2 --atlas-extrude --pivot 0.5,0.5 --loop false --anim-name hit_spark

# 批量渲染清单（预检唯一 ID 与输出目录；单项失败不影响其余成功结果）
node src/cli.ts batch examples/batch_manifest.json

# 兼容旧版 P0/P1 快捷渲染入口
npm run --silent render -- examples/shockwave.json --out output
```

### 路径语义与冲突策略

- 内置预设相对于模块安装目录解析（可在任意工作目录下正常运行）。
- CLI 命令行文件参数相对于当前工作目录（`cwd`）解析。
- `png` 节点的 `params.path` 相对于**对应配方文件所在目录**解析。复制配方、生成变体或将调参结果另存到其他目录时，会自动重写相对 PNG 路径，使其仍指向原始素材。
- 内置 `presets/` 目录严格只读。所有输出命令绝不清空 `--out` 中无关的已有文件，并拒绝覆盖输入配方或输入 PNG 文件（在 `batch` 中，该保护覆盖整份清单中所有任务的配方与 PNG 素材，以及清单文件自身）。
- `preset-copy`、`variants`、`preview`、`tune --out`、`batch` 任务及 MCP `pixelfx_render` 在未传入 `--overwrite` / `overwrite: true` 时拒绝覆盖已有目标文件或产物。CLI `render` 会覆盖自身对应的输出产物（`frames/*.png`、`spritesheet.png`、`preview.gif`、`metadata.json`），同时保留无关文件，并仍拒绝覆盖输入文件或 `presets/`。

### npm 脚本

| 命令 | 用途 |
| --- | --- |
| `npm run check` | 运行严格的 `tsc --noEmit` 类型检查及全部根项目测试 |
| `npm --prefix mcp run check` | 对 MCP 适配层做类型检查并运行真实 stdio MCP 客户端端到端测试 |
| `npm run list` | 等价于 `node src/cli.ts list` |
| `npm run describe -- <type>` | 等价于 `node src/cli.ts describe <type>` |
| `npm run validate -- <recipe.json>` | 等价于 `node src/cli.ts validate <recipe.json>` |

## 可选本地 MCP 服务（`mcp/`）

基于 `@modelcontextprotocol/sdk@1.32.3` 与 `zod@3.25.76` 实现，仅使用 **stdio** 传输（不开放 HTTP 端口，`stdout` 仅发送 MCP 协议消息）。

### 手动启动

```bash
node mcp/src/server.ts --work-root <workspace-dir> --out-root <output-dir>
```

`--work-root` 与 `--out-root` 在启动时即锁定，工具参数无法更改。读取限制在 `work-root` 内（执行 `realpath` 与符号链接边界校验，拒绝远程 URL），写入限制在 `out-root` 内。内置预设始终只读。

### 可移植的 MCP 客户端配置示例

```json
{
  "mcpServers": {
    "pixelfx": {
      "command": "node",
      "args": [
        "<path-to-pixelfx>/mcp/src/server.ts",
        "--work-root",
        "<your-workspace-dir>",
        "--out-root",
        "<your-output-dir>"
      ]
    }
  }
}
```

### 已暴露的 MCP 工具

`pixelfx_list`、`pixelfx_describe_node`、`pixelfx_copy_preset`、`pixelfx_palettes`、`pixelfx_palette_get`、`pixelfx_palette_import`、`pixelfx_palette_extract`、`pixelfx_validate`、`pixelfx_preview`（直接返回 `image/png` 图像内容块与帧坐标映射）、`pixelfx_analyze`、`pixelfx_tune`、`pixelfx_variants`、`pixelfx_render`、`pixelfx_batch`。

## Agent Skill 安装

可分发的技能文件位于 [`skills/pixelfx/SKILL.md`](skills/pixelfx/SKILL.md)。

- **Codex（项目级技能）**：将 `skills/pixelfx/` 复制到 `<your-project>/.agents/skills/pixelfx/`。
- **Claude Code（项目级技能）**：将 `skills/pixelfx/` 复制到 `<your-project>/.claude/skills/pixelfx/`。

## 预设与示例

| 文件 | 特效类型 | 模式 | 说明 |
| --- | --- | --- | --- |
| [`presets/fire.json`](presets/fire.json) | `graph` | 循环 | 暖色火焰，含卷动火舌与上升火星 |
| [`presets/smoke.json`](presets/smoke.json) | `graph` | 一次性 | 冷灰烟团向上翻腾膨胀并溶解消散 |
| [`presets/lightning.json`](presets/lightning.json) | `graph` | 一次性 | 蓝白分叉闪电，带瞬亮与余辉 |
| [`presets/explosion.json`](presets/explosion.json) | `graph` | 一次性 | 实心湍流火球爆裂，带重力下坠碎屑 |
| [`presets/slash.json`](presets/slash.json) | `graph` | 一次性 | 收尖弯月形刀光挥斩 |
| [`presets/portal.json`](presets/portal.json) | `graph` | 循环 | 中空紫色传送门，含旋转漩涡与光点 |
| [`presets/cloudscape.json`](presets/cloudscape.json) | `graph` | 循环 | 横幅 `128×64` 满幅分层云海（原生 `posterize`、`levels`、`gradient`） |
| [`presets/nebula.json`](presets/nebula.json) | `graph` | 循环 | 竖幅 `64×128` 满幅深空星云（`cellular`、`sparkle`、`levels`） |
| [`presets/water_ripples.json`](presets/water_ripples.json) | `graph` | 循环 | `96×96` 俯视满幅水面，仅 7 个节点呈现 5 处错峰冒泡 `ripples` |
| [`presets/aurora.json`](presets/aurora.json) | `graph` | 循环 | 横幅 `128×64` 满幅极光幕布（`displace` `clamp`、`sparkle`） |
| [`presets/rain.json`](presets/rain.json) | `graph` | 循环 | 横幅 `96×64` 满幅斜向雨幕与地面水花涟漪 |
| [`presets/shield.json`](presets/shield.json) | `graph` | 循环 | 透明前景能量护盾（`cellular` 网格、脉动边缘与高光） |
| [`presets/heal_motes.json`](presets/heal_motes.json) | `graph` | 循环 | 透明侧视上浮治疗光点，含光晕与星芒闪烁 |
| [`presets/hit_spark.json`](presets/hit_spark.json) | `graph` | 一次性 | 透明受击命中火花（十字斩光、八芒 `sparkle`、光环与爆裂碎屑） |
| [`presets/sunbreak_clouds.json`](presets/sunbreak_clouds.json) | `graph` | 循环 | 超宽幅 `320×132` 青金破晓云海风景（云层遮挡 `godRays`、体积 `cumulus`、图形网点 `dither`、水面 `reflect`、`bloom` 与 `chromaticAberration`） |
| [`presets/alpine_lake.json`](presets/alpine_lake.json) | `graph` | 循环 | 黄昏 `256×128` 高山湖泊风景（多层视差 `ridge` 山脉、`rimLight` 逆光棱边、山峰遮挡日落 `godRays`、`sky`、`cumulus`、湖面 `reflect` 与 `bloom`） |
| [`presets/moonlit_coast.json`](presets/moonlit_coast.json) | `graph` | 循环 | 月夜 `256×128` 迷雾海岸风景（`sky`、`sparkle` 星空、云隙月光 `godRays`、`ridge` 海岸崖壁、`rimLight`、交叉排线 `dither` 与海面 `reflect`） |
| [`presets/granite_valley.json`](presets/granite_valley.json) | `graph` | 循环 | 手绘风 `320×180` 日间花岗岩平顶台地峡谷（`mesa` 岩层、`floating` 金底浮云、秋林松树与岸石 `treeline`、`glassy` 镜面湖 `reflect`） |
| [`presets/pastel_dusk_lake.json`](presets/pastel_dusk_lake.json) | `graph` | 循环 | 手绘风 `320×180` 粉紫暮色湖畔（阶梯日晕 `celestial`、斜向彩带 `ribbon` 云、`alpine` 远山、秋林 `treeline` 与 `glassy` 镜面湖） |
| [`presets/starry_fjord.json`](presets/starry_fjord.json) | `graph` | 循环 | 手绘风 `320×180` 星夜雪山峡湾（横条纹 `stripes` 夜空、点状星芒 `sparkle`、阶梯弯月 `celestial`、雪线 `alpine` 群峰、松林 `treeline` 与 `glassy` 镜面倒影） |
| [`presets/arcane_vortex.json`](presets/arcane_vortex.json) | `graph` | 循环 | 透明前景 `64×64` 奥术漩涡法阵（`caustics` 经 `polar` 螺旋极坐标包裹 + `sine` 驱动光环 + 自动取邻色 `outline`） |
| [`presets/rune_relic.json`](presets/rune_relic.json) | `graph` | 循环 | 透明前景 `64×64` 伪 3D 悬浮符文遗物（`transform` `cleanEdge` 旋转、`pingpong` 往复、`normalLight` 色带光照、`extrude2d` 挤出与正弦摆动 `particles`） |
| [`presets/sunset_lighthouse.json`](presets/sunset_lighthouse.json) | `graph` | 循环 | 手绘风 `320×180` 海面夕阳灯塔风暴云海景（体积多穹顶 `storm`/`cauliflower` `cumulus` 与金色底光 `underlight`、海岸灯塔/守灯人小屋/岩岛/小船尾浪/海鸟 `landmark`、`glassy` 镜面波纹与暖金星芒 `reflect`） |
| [`examples/shockwave.json`](examples/shockwave.json) | `shockwave` | 一次性 | P0 蓝紫色魔法冲击波 |
| [`examples/orb.json`](examples/orb.json) | `graph` | 循环 | P1 青绿色脉动能量球（体现分支复用） |
| [`examples/comet.json`](examples/comet.json) | `graph` | 一次性 | P1 暖金色斜向拖尾彗星 |
| [`examples/loop_pulse.json`](examples/loop_pulse.json) | `graph` | 循环 | P4.1 周期关键帧（`loop: true`）跨零脉动核心与光环 |
| [`examples/portrait_drift.json`](examples/portrait_drift.json) | `graph` | 循环 | P4.2 竖幅 `64×128` 满幅 `displace`（`boundary: "clamp"`）与正圆月环 |
| [`examples/landscape_horizon.json`](examples/landscape_horizon.json) | `graph` | 循环 | P4.2 横幅 `128×64` 满幅 `displace`（`boundary: "wrap"`）与正圆日环 |
| [`examples/sword_glow.json`](examples/sword_glow.json) | `graph` | 循环 | P3 原创 24×24 透明道具 PNG（`examples/assets/crystal_sword.png`），叠加背后蓝光与前景粒子 |
| [`examples/palette_prism.json`](examples/palette_prism.json) | `graph` | 循环 | P5.1 多色棱镜光球示例（全局 12 色 + 节点独立 8/6/5 色色板） |
| [`examples/sword_palette_map.json`](examples/sword_palette_map.json) | `graph` | 静态 | P5.2 彩色 PNG 素材（`examples/assets/crystal_sword.png`）经 `paletteMap` 最近 RGB 匹配至 `twilight_cga` |
| [`examples/lava_cycle.json`](examples/lava_cycle.json) | `graph` | 循环 | P5.2 静止熔岩地形经 `paletteCycle` 实现 `molten_lava` 色带无缝循环流动 |
| [`examples/lava_variants.json`](examples/lava_variants.json) | 变体清单 | — | P5.2 基于 `lava_cycle` 的 `ocean_caustics`、`cyber_neon` 与反向 `rainbow_prism`（`overrides.nodePalettes`）多套配色变体 |
| [`examples/large_aura_512.json`](examples/large_aura_512.json) | `graph` | 循环 | P5.5 大画布 `512×512×16` 脉动光环（含可 GPU 加速的 `outline`） |
| [`examples/long_cycle_128.json`](examples/long_cycle_128.json) | `graph` | 循环 | P5.5 长动画 `128×128×128` 循环换色示例（`000.png..127.png`，自动网格 `spritesheet`） |
| [`examples/fire_variants.json`](examples/fire_variants.json) | 变体清单 | — | 苍蓝与翠绿火焰变体定义 |
| [`examples/cloudscape_variants.json`](examples/cloudscape_variants.json) | 变体清单 | — | `cloudscape` 晴空与晚霞纯换色变体（形状与节奏完全一致） |
| [`examples/batch_manifest.json`](examples/batch_manifest.json) | 批量清单 | — | 批量渲染两份火焰变体与水晶剑光晕示例 |
| [`examples/p43_batch_manifest.json`](examples/p43_batch_manifest.json) | 批量清单 | — | P4.3 批量渲染云海晚霞、水面涟漪、竖幅星云、治疗光点与命中火花 |
| [`examples/p44_engine_batch_manifest.json`](examples/p44_engine_batch_manifest.json) | 批量清单 | — | P4.4 含 `engineExport` 选项的批量导出示例（竖幅循环与单次火花，同时导出 Godot 4 与 Unity 6） |

## 动态调色板与节点独立配色

- 全局 `palette` 支持 **2～256** 个 `#RRGGBB` 十六进制颜色（统一转为大写、保留原序、允许重复色、解析后不可变）。
- `graph` 配方中的任意节点均可在与 `params` 同级的位置设置可选 `palette` 字段（2～256 个 `#RRGGBB` 颜色）：
  - **`colorize` 节点**：优先使用节点自身 `palette`，否则继承全局 `palette`。`stepped`、`dither`、`smooth` 三种模式均按实际色数映射，保留 `gamma`、`alphaThreshold` 与 Bayer 4×4 抖动行为，且不会重复着色。
  - **其他图像节点**（包括 `png`、`ring`、`sparkle`、`levels` 等）：仅在显式配置节点 `palette` 时，对自身输出执行一次默认硬分层（`stepped`，`gamma = 1`，`alphaThreshold = 0`）亮度映射并保留透明度，不污染输入或共享分支；未指定时保持原输出颜色不变。
- 旧版 `shockwave` 的四档强度按 `round(i * (N - 1) / 3)` 映射至动态色板，完整保留原四档造型。
- `metadata.json`、CLI `validate`/`render` 与 MCP `pixelfx_validate`/`pixelfx_render` 在存在节点独立色板时同步输出 `nodePalettes`。`posterize` 保持独立的通道色阶量化语义。
- **内置调色板库（共 18 套原创）**：`gameboy_moss`（4）、`amber_crt`（4）、`twilight_cga`（8）、`frost_fire`（8）、`ocean_caustics`（12）、`molten_lava`（12）、`cyber_neon`（12）、`forest_canopy`（8）、`sunset_dune`（8）、`rainbow_prism`（16），以及 8 套风景专用色板：`emerald_sunbreak`（8）、`alpine_dusk`（8）、`misty_peaks`（8）、`golden_horizon`（8）、`pastel_sunset_lake`（8）、`granite_canyon_gold`（8）、`starry_fjord_night`（8）、`storm_lighthouse_dusk`（8）。支持通过 CLI（`palettes`、`palette-get`）与 MCP（`pixelfx_palettes`、`pixelfx_palette_get`）按中英文标签与色数发现和读取。
- **导入与 PNG 提取**：CLI（`palette-import`、`palette-extract`）与 MCP（`pixelfx_palette_import`、`pixelfx_palette_extract`）支持导入本地 `.hex`（兼容 6 位 `#RRGGBB` 与 8 位 `#RRGGBBAA`、自动剥离 UTF-8 BOM、支持 `;`/`//` 注释、保留顺序与重复色、报告精确行号）、`.gpl`（校验 `GIMP Palette` 文件头、`#` 注释、`Name:`/`Columns:`、`0..255` 通道与行号）、`.pal`（`JASC-PAL 0100` 标准格式）与 `.json`（LoSpec `{ name, colors }` 或纯十六进制数组），以及从本地透明 PNG 提取 2～256 色（忽略 `alpha = 0`、未超额原色全量保留、超额使用确定性有界中位切分选取真实代表色、不足 2 色给出明确诊断）。复用既有大小限制、`workRoot`/符号链接边界与输出防覆盖保护，禁止网络读取，渲染阶段不执行文件 I/O。
- **`paletteMap` 与 `paletteCycle`**：
  - `paletteMap`：按输入像素**实际 RGB** 与目标色板的颜色距离做最近色匹配（默认欧氏平方 `rgb`，可选 `redmean`；等距优先取最小索引），保留透明度且不执行默认亮度映射。
  - `paletteCycle`：按色板索引随帧周期偏移（支持 `forward`/`reverse`、整数 `cycles`、负偏移欧氏取模 `offset`、可选局部色段 `rangeStart`/`rangeEnd`、`exactMatch: true` 保留未命中原色；重复色固定取首次出现/最小索引；非整除帧数自然回绕且不额外生成重复末帧）。任意彩色图可前置 `paletteMap` 后再循环。
- **节点色板批量覆盖**：`variants`、`batch` 与 MCP `pixelfx_render` 的 `overrides` 支持 `nodePalettes: { "<nodeId>": ["#RRGGBB", ...] }`，严格校验节点 ID 与 2～256 色合法性，不污染源配方。

## 内置节点库（共 44 种）

- **基础与特效（23 种）**：`circle`、`ring`、`noise`、`fractalNoise`、`particles`（支持 `life > frames` 无状态多周期循环预热、正弦摆动 `wiggleAmp`/`wiggleFreq` 与 `sizeCurve: "shrink" | "grow" | "bell"`）、`stroke`、`png`、`outline`（支持 `outside`/`inside` 内外描边、`selective` 自动取邻色描边、8 方位 `direction` 过滤、`offset` 间隙与 `outlineOnly` 独立层，CPU/WebGPU 逐字节一致）、`glow`、`blend`（支持 `normal`、`add`、`multiply`、`screen`、`overlay`、`softLight`、`hardLight`、`darken`、`lighten`、`subtract`、`colorDodge`）、`colorize`、`mask`、`transform`（支持 `nearest`、严格保色的 `cleanEdge` 45°/2:1 斜率重构旋转缩放、`scale2x`、`flipX`/`flipY` 与整数吸附 `roundPosition`）、`displace`、`dissolve`、`posterize`、`levels`、`gradient`、`cellular`（`f1`/`f2`/`edge` 与无顶点收缩的等宽 `border`）、`ripples`、`sparkle`（支持 `solid` 连续光束与 `dotted` 像素点状十字星芒）、`paletteMap`、`paletteCycle`。
- **像素风格化、极坐标扭曲、伪 3D 与程序化纹理（7 种）**：`polar`（`cartesianToPolar`、`polarToCartesian`、`twirl` 漩涡）、`pixelClean`（2×2 L 角去锯齿 `deCorner` + 孤立噪点清理 `deStray` + 针孔填补 `fillPinhole`）、`smear`（不混脏色的运动拖影，支持扇形 `spread` 与亮度成比例拉伸 `brightProportional`）、`extrude2d`（伪 3D 精灵厚壁挤出 + 1px 棱边高光 + 硬像素阴影 `shadow`）、`normalLight`（斜角/亮度法线贴图与像素色带化 `bands` 2D 光照）、`caustics`（无缝循环梯度扭曲水波焦散 `caustics`、谐波流光 `flow` 与晶体碎片 `shard`）、`blobify`（高效可分离融球合并器）。
- **手绘像素风景、林线、地标舟楫、天体光晕、遮挡光照、网点抖动与光学后处理（14 种）**：`sky`（支持 `stripes` 水平条纹暮色/夜空）、`cumulus`（支持 `bank` 云墙、`floating` 平底浮云、`ribbon` 斜向云带、`parted` 破云，以及多层级体积穹顶 `storm` 对开风暴云 / `cauliflower` 花椰菜云团 / `cascade` 斜向逆光叠浪云与地平线暖光反射 `underlight`）、`ridge`（支持 `smooth`、`ridged`、`terrace`、`jagged`、`alpine` 阿尔卑斯三角峰、`mesa` 平顶花岗岩台地、`canyon` V 形峡谷，以及 `painterly` 双色分面/岩层与 `snowLine` 雪线）、`treeline`（支持 `conifer` 针叶松、`deciduous` 阔叶秋林、`mixed` 混合林、`rocks` 岸石）、`landmark`（支持手绘海岸灯塔与守灯人小屋 `lighthouse`、分层岩岛 `island`、带白浪与水面倒影的航行小船 `boat`、红帆船 `sailboat`、湖畔木屋 `cabin` 与振翅海鸟 `birds`）、`celestial`（原生色板 `sun`/`fullMoon`/`crescent` 弯月与阶梯同心像素光晕）、`godRays`、`rimLight`、`dither`（13 种纹理含 `screentone`、`stripes` 与蛇形扫描 `atkinson`/`floydSteinberg` 误差扩散）、`reflect`（`wavy` 波纹与 `glassy` 静水镜面微闪，支持 `rippleContrast` 细波纹理与 `glintWarmth` 星芒色温）、`bloom`、`chromaticAberration`、`vignette`、`colorAdjust`。
- 单配方节点图上限已提升至 **64 节点**。执行 `node src/cli.ts describe <type>` 可查询权威的实时端口、默认值、参数范围、单位及可动画标志。

## 画布尺寸与边界采样

- `graph` 配方支持方形 `"size"`，或成对的 `"width"` 与 `"height"`（范围均为 `16..1024` 的整数；禁止混填 `"size"` 与 `"width"`/`"height"`，也禁止仅填其一）。联合总像素预算为 `width × height × frames ≤ 8,388,608`（`frames` 范围 `1..256`，支持 `1024×1024×8`、`512×512×32`、`256×256×128`、`128×128×256`、`1024×256×32`、`256×1024×32` 等组合）。
- **帧命名与雪碧图排布**：`<= 100` 帧保持两位补零（`00.png..99.png`）；`101..256` 帧自动切换三位补零（`000.png..255.png`）以保证字典序排序。`spritesheet.png` 在 `width × frames <= 4096`（或旧预算 `frames <= 64 && max(width, height) <= 256 && width × height × frames <= 1,048,576`）时保持原有横向单行（`layout: "horizontal"`），更宽的新配方自动折行为多行网格（`layout: "grid"`，宽度 `<= 4096 px`，`metadata.json` 记录精确 `columns`、`rows`、`x`、`y`）。
- **预览与批量内存保护**：`preview` 在分配缓冲前限制输出不超过 `4096 px/边` 与 `4,194,304` 像素（超限时提示降低 `scale` 或减少帧数）。异步 `batch` 改为单任务完成即预检写盘并立即释放 RGBA 缓冲，不再累积全批 32 任务的帧内存，同时保留全局输入防覆盖、失败隔离与按清单原序返回。
- **P5.5 本机 RTX 5060 Laptop GPU 扩容实测**（`node scripts/benchmark-scaling.ts --out output/p55/scaling_bench.json`，独立子进程逐级测量，复用正式配方解析与默认参数、通过非退化及动态变化校验、验证 CPU/GPU/worker 逐帧 `diffBytes === 0`、使用正式 `composeSpritesheet` 与真实磁盘导出、记录系统峰值 `maxRSS`，15.2 GB RAM）：
  - **4M 像素**（`16 MiB` RGBA）：`light 512×512×16` CPU `185.73 ms` / GPU 热运行 **`82.33 ms`**（`2.26×`，`grid 2048×2048`，编码 `437.90 ms`，完整导出 `440.59 ms`，峰值 RSS `362.21 MB`）；`light 1024×1024×4` CPU `239.91 ms` / GPU 热运行 **`69.85 ms`**（`3.43×`，`horizontal 4096×1024`，完整导出 `396.70 ms`，峰值 RSS `368.15 MB`）；`light 128×128×256` CPU `188.15 ms` / GPU 热运行 **`130.81 ms`**（`1.44×`，`grid 2048×2048`，完整导出 `634.10 ms`，峰值 RSS `381.04 MB`）；`png 512×512×16` CPU `156.91 ms` / GPU 热运行 **`17.52 ms`**（`8.95×`，峰值 RSS `346.98 MB`）；`pal 512×512×16` CPU `124.71 ms` / GPU 热运行 **`45.73 ms`**（`2.73×`）；`dyn 512×512×16` CPU `599.54 ms`（完整导出 `632.14 ms`，峰值 RSS `206.52 MB`）。
  - **8M 像素**（`32 MiB` RGBA，最终选定上限）：`light 512×512×32` CPU `401.85 ms` / GPU 热运行 **`151.09 ms`**（`2.66×`） / `workers=4` **`257.47 ms`**（`1.56×`，`grid 3072×3072`，完整导出 `891.48 ms`，峰值 RSS `612.35 MB`）；`dyn 512×512×32` CPU `1,185.62 ms` / `workers=4` **`563.40 ms`**（`2.10×`，`grid 3072×3072`，完整导出 `1,472.32 ms`，峰值 RSS `445.72 MB`）；`pal 1024×1024×8` CPU `259.58 ms` / GPU 热运行 **`54.42 ms`**（`4.77×`） / `workers=4` `260.68 ms`（`1.00×`，`grid 3072×3072`，完整导出 `1,117.51 ms`，峰值 RSS `629.19 MB`）。
  - **16M 像素**（`64 MiB` RGBA，按 schema 补全默认参数的探索性 CPU 实测，暂不放开）：`dyn 512×512×64` CPU `2,638.67 ms` + 编码 `2,457.87 ms`（合计 `5.10 s`，`grid 4096×4096`，峰值 RSS `412.28 MB`）；`light 1024×1024×16` CPU `1,014.59 ms` + 编码 `1,550.49 ms`（峰值 RSS `390.55 MB`）；`pal 1024×1024×16` CPU `429.69 ms` + 编码 `2,052.70 ms`（峰值 RSS `401.54 MB`）。
  - 引擎图集上限保持单边 `4096 px` / 总像素 `4,194,304`；超限序列（如 `1024×1024×8`）在渲染及写盘前明确拒绝，零残留文件。
- 归一化 `x`/`y` 坐标分别按宽、高换算；`circle` 与 `ring` 半径（以及描边宽度/曲率与粒子发射半径）按短边 `min(width, height)` 换算，保证矩形画布上依然保持正圆。`png` 保持素材原始比例。
- `transform` 与 `displace` 提供显式 `"boundary"` 枚举参数（默认 `"transparent"`，可选 `"clamp"` 或 `"wrap"`），采样保持最近邻像素硬边。需注意：`"wrap"` 仅在位移或扭曲越界时做周期取样以避免意外透明缺口，**不代表任意画面天然可空间无缝平铺**，且空间平铺与时间循环（`"loop": true`）是两个独立概念。

## 循环、缓动与程序化驱动器

数值关键帧轨道支持 `loopMode`（完全兼容旧版布尔 `"loop"`）、14 种缓动曲线与可选程序化 `driver` 修饰器：

- **`loopMode` 循环模式**：
  - `"hold"`（默认 / `loop: false`）：在 `[首键, 末键]` 区间外维持端值。
  - `"wrap"`（`loop: true`）：以配方 `frames` 为周期，末键通过自身的 `easing` 跨过周期边界插值回首键。
  - `"loop"`：将 `[首键, 末键)` 子区间沿时间轴周期重复。
  - `"pingpong"`：在 `[首键, 末键]` 之间三角波往复折返（不重复停留端点帧）。
- **缓动曲线**：`linear`、`step`、`smoothstep`、`easeIn`、`easeOut`、`easeInOut`、`cubicIn`、`cubicOut`、`cubicInOut`、`backIn`、`backOut`、`backInOut`、`bounceOut`、`elasticOut`（最终采样值自动安全钳位至参数合法范围）。
- **程序化 `driver`（单关键帧轨道即可驱动动画）**：
  - `sine`（`amplitude`、`cycles`、`phase`）：整数 `cycles` 天然无缝周期呼吸/悬浮。
  - `wiggle`（`amplitude`、`frequency`、`octaves`、`seed`、`loop`）：确定性 1D 周期抖动/火光闪烁。
  - `snap`（`step`）：将连续变化量化为阶梯像素步进。

验收循环动画时需明确区分以下三个概念：

- **时间相位（`loop: true`）**：按 `frames` 对关键帧参数做周期插值，让运动状态跨过第 `0` 帧时保持连续。
- **循环接缝观感（`analyze` / `pixelfx_analyze` 的 `loopSeam`）**：仅当全部帧按时序（`0..N-1` 且 `N >= 2`）分析时，对比末帧到首帧与正常相邻帧的可见变化比例（中位数与 P95）及差异强度（忽略 `alpha = 0` 下的隐藏 RGB，计入 `alpha` 变化，并区分 `static`、`empty` 与 `insufficient_data`）。诊断仅提示突跳风险，**不把首尾像素完全相同作为通过判据**——连续运动中首尾相同反而可能产生短暂“停顿感”。
- **GIF 播放次数**：`preview.gif` 写入无限循环标记（`loop: 0`），仅指示播放器重复播放文件，并不代表动画自身过渡无缝。

## 游戏引擎适配导出（Godot 4 与 Unity 6）

引擎导出为**显式可选**功能，通过 CLI（`--engines godot4,unity6`）、MCP（`pixelfx_render` 的 `engines` 参数）或批量任务（`engineExport`）触发，默认旧导出路径和格式保持不变，基础 CLI 不依赖任何引擎包。

- 共用无损 RGBA8 多行网格图集与带版本可移植清单（`schemaVersion: 1`，左上角像素原点）：`engine/atlas.png` 与 `engine/atlas.json`（含透明 `padding`、可选 1px `--atlas-extrude` / `atlasExtrude` 边缘挤出防采样渗色、`columns`、`rows`、`fps`、`frameDurationMs`、`loop`、归一化 `pivot` 及相对纹理文件名）。图集上限为单边 `4096 px`、总像素 `4,194,304`。
- **Godot 4**（[`engines/godot4/`](engines/godot4/README.md)）：生成 `engine/godot4/sprite_frames.json` 与起步 `sprite_frames.tres`，并提供可复用 `pixelfx_loader.gd` / `pixelfx_player.gd`（`AtlasTexture`、`SpriteFrames`、`TEXTURE_FILTER_NEAREST`、`Lossless`、`centered = false` 与左上原点 `offset`）。
- **Unity 6**（[`engines/unity6/`](engines/unity6/README.md)）：生成 `engine/unity6/unity6_meta.json`（已翻转至左下角原点的 `rect` 与 `pivot`），并提供可复用 `PixelFxAtlasImporter.cs` / `PixelFxPlayer.cs`（`Sprite.Create`、`FilterMode.Point`、`Uncompressed`、`alphaIsTransparency`、`mipmapEnabled = false`）。
- **验证边界说明**：已完成非对称矩形、非中心锚点、带间距多行且末行未满图集的逐帧像素回切、坐标/锚点转换、播放时序、循环/单次语义及 CLI/MCP/批量路径与覆盖保护测试；本机未安装 Godot 4 / Unity 6 编辑器，未在真实引擎编辑器中执行实际导入验证。

## 性能与 CPU 多线程

- **跨帧静态子图缓存**：严格限定在单个 `createRenderer` 实例作用域内（上限 `16 MiB` / `64` 条）。仅当节点自身无时间依赖、无动画轨道且所有上游均静态时才复用（例如 `lava_cycle` 的静态 `fractalNoise`/`colorize` 与 `sword_glow` 的 `png` 节点仅计算 1 次）。`particles`、`ripples`、`sparkle`、`paletteCycle`、带流动的 `fractalNoise`、`loop: true` 的 `cellular` 及未知节点类型均保守按动态处理；返回帧缓冲区始终拷贝，避免调用方修改污染缓存。
- **计算热点优化**：`cellular` 按帧预计算格点特征偏移并用平方距离比较替代逐像素重复哈希、三角函数与 `Math.hypot`；`fractalNoise` 将倍频循环外提至 `(y, x)` 之外并跨行复用格点哈希。全部输出保持严格确定性（精确匹配 21 份旧配方 / 372 帧 SHA256 基线）。
- **可选 `worker_threads`（`--workers` / `workers`，范围 `1..32`，默认 `1`）**：接入 CLI `render`/`batch` 与 MCP `pixelfx_render`/`pixelfx_batch`（总像素低于 `131,072` 的小任务自动走串行）。主线程保留全部输入/输出预检、PNG 解码与写盘控制，持久化有界 `WorkerPool` 在多任务批处理期间复用已预热的 worker 线程并通过零拷贝 ArrayBuffer 传回帧缓冲，在 `finally` 中可靠释放。

## 可选 WebGPU 后端（`--backend` / `backend`）

- **可选且默认兼容**：同步 CPU 渲染保持默认（`backend: "cpu"`）。可选依赖 `webgpu`（`dawn-gpu/node-webgpu` v0.6.2，预编译 Dawn 原生插件，磁盘占用约 131 MB）仅在显式请求 `auto` 或 `webgpu` 时惰性加载；纯 CPU 环境可使用 `npm install --omit=optional` 安装。TypeScript 检查使用最小结构接口，不强制依赖 `@webgpu/types`。
- **后端取值**（CLI `render`/`batch` 的 `--backend` 与 MCP `pixelfx_render`/`pixelfx_batch` 的 `backend`）：
  - `cpu`（默认）：CPU 渲染（`workers > 1` 时可启用 `worker_threads`）。
  - `auto`：适配器可用且配方包含受支持 GPU 节点时走 WebGPU；运行时缺失、无适用节点或执行失败时安全回退 CPU 并通过 `fallbackReason` 披露原因。
  - `webgpu`：严格要求可用适配器及至少一个受支持 GPU 节点，不可用或失败时直接返回清晰错误，不静默回退。
- **首批 WGSL compute shader（纯整数/定点精确算法，与 CPU RGBA8 逐字节一致）**：`paletteMap`（2–256 色、`rgb` 与放大 512 倍的精确整数 `redmean`、等距取最小索引、重复色、透明度保留）、`paletteCycle`（正反向、循环次数、偏移、局部色段、重复色、`exactMatch`）、`outline`（半径 `1..6`、四/八邻域、内外描边 `side`、偏移间隙 `offset`、8 方位 `direction`、邻色混合 `selective`、`outlineOnly`、透明度阈值、动画 `brightness`/`alpha`、显式节点独立 `palette`）。混合图中其余节点保留 CPU 执行，避免重复着色或污染共享分支。
- **适配器披露与资源安全**：软件/回退适配器（`isFallbackAdapter`、SwiftShader、llvmpipe、WARP/Microsoft Basic Render Driver）及未知适配器绝不标记为 `hardwareAccelerated: true`。管线与缓冲池有界复用（`16 MiB` / `24` 条），设备丢失后下次获取自动重建；GPU 批量任务复用同一会话顺序执行，避免重复创建设备与并发争抢。全部帧在内存中完成后再写盘，GPU 失败零半残导出。
- **本机 RTX 5060 Laptop GPU 实测**（Node `24.21.0`，`webgpu@0.6.2`，D3D12 驱动 `32.0.16.1088`，`isFallbackAdapter: false`，设备初始化 `30.02 ms`，着色器冷编译 `9.70–14.55 ms` 首次后缓存）：
  - 小图配方（`48×48`～`64×64`）受调度与读回开销主导，通常**未获加速**（`sword_palette_map` `48×48×1`：CPU `0.11 ms` vs GPU `0.34 ms`，`0.31×`；`comet`/`orb`/`fire`/`explosion`/`portal`/`smoke`：`0.67×–0.88×`；`lava_cycle`：`2.67 ms` vs `2.60 ms`，`1.02×`）。
  - 高负载 256 色配方（`256×256×12`，`paletteMap(redmean)` + `paletteCycle` + `outline(r=6, 8邻域)`）：CPU `85.57 ms` vs GPU 热运行 `35.47 ms`（端到端提速 **`2.41×`**，25 次调度传输与读回仅 `8.35 ms`）。

## 导出格式限制

- **PNG（`frames/*.png`、`spritesheet.png`）是验收基准**，完整保留非预乘 RGBA8 色彩与半透明 alpha 通道。
- **GIF（`preview.gif`）仅用于快速预览**：支持 1 位透明（`alpha < 128` 映射至透明索引 `0` 并使用 `disposal = 2` 防残影）、最多 255 个不透明色（`<= 255` 时精确无损映射；超过 255 色时优先原样保留高频主色，其余颜色确定性映射至非补齐的有效色槽），并采用累计整厘秒帧延迟（`metadata.preview` 兼容原标称 `delayMs`，新增 `frameDelaysMs`、`durationMs` 与 `minDelayClamped` 对齐实测 GIF）。在 1–50 fps 下累计时刻误差不超过 5 ms（例如 12 fps 下 48 帧为 4000 ms、36 帧为 3000 ms）；在 51–60 fps 下保留 20 ms 最短帧延迟并通过 `minDelayClamped: true` 披露实际更长的总时长。
- **导出裁剪与整数放大（`--trim` / `--scale 1..8`）**：`--trim` 按全序列非透明联合包围盒统一裁切空白边距（并在 `metadata.json` 记录 `trim` 与 `sourceFrameWidth`/`sourceFrameHeight`）；`--scale` 以最近邻整数倍无损放大导出的 PNG 帧、雪碧图与预览 GIF。

## 开源协议与致谢

本项目基于 [MIT License](LICENSE) 开源。

- 节点工作流与部分 2D 像素算法设计灵感参考自 [Ttanasart-pt/Pixel-Composer](https://github.com/Ttanasart-pt/Pixel-Composer)（MIT License，Copyright © 2023 Tanasart）。
- CleanEdge 像素画保色旋转与斜率重构算法改编自 torcado 的 [cleanEdge](https://gist.github.com/torcado194/e2794f5a4b22049ac0a41f972d14c329) 着色器（MIT License，Copyright © 2022 torcado）。
