# mc-agent v2 架构与详细实现规范

> 状态：冻结（2026-11-25）。实现阶段只允许修硬错误；语义改动另开修订文档。

---

## 1. 设计不变量、分层总览与依赖图

### 1.1 硬不变量

1. **观测收敛与非作弊**：服务端只读 Mod (`mods/mcagent/src/main`) 是**唯一权威观测源**。严禁透视未暴露方块（仅扫描与空气/流体相邻的表面壳）；严禁偷看未打开容器的内部槽位（窗口状态仅在玩家实际打开该容器时可读）；服务端 Mod 绝不修改世界。
2. **客户端驱动零探针**：彻底删除客户端所有只读方法（`ClientReads.java` 与 Mineflayer 读方法），`raycast`、`recipes`、`window`、`worldInfo` 全部由服务端只读 Mod 权威提供。
3. **双后端零业务漂移**：同时保留 `mineflayer`（无头评测主力）与 `client-mod`（真实客户端/未来视觉接缝），但二者均退化为实现同一套 `BodyPort` 的哑驱动，严禁在驱动层写合成/熔炼/挖穿/安全策略。
4. **全系统唯一 IR**：只有 L3 编排层存在声明式 `Flow IR`；L0 是薄接口 `BodyPort`，L1/L2 是普通 TypeScript 实现（全仓只写一份）。
5. **不时停实机语义**：LLM 思考期间世界继续运行；由常驻进程内的 `EventBus`、`GuardEngine`（实时抢占）和 `IdleReflex`（思考空窗期保命）兜底。
6. **三值逻辑与因果诚实**：保持 Kleene 三值（`true | false | undefined`），`unknown` 永不塌缩为 `false`；效果轴（`effectStatus`）与控制轴（`controlStatus`）正交；严格执行 `pass ⇒ changed`（已满足且世界无变化报 `no_op`）。守卫默认 fail-closed：未知连续 3 tick 才判 `guard_tripped`，只有显式 `onUnknown: 'ignore'` 的局部非致命守卫可例外。
7. **零模块级全局可变状态**：所有游标、句柄缓存、Watcher、Guard 栈全部挂在 `ResidentRuntime` 实例上，天然支持多实例与测试隔离。

### 1.2 分层与依赖方向（强制单向）

```text
                       ┌─────────────────────────────────────────────┐
                       │                 LLM (MCP)                   │
                       │  日常主力: obs.look + L2(默认detail/compact) │
                       │  复杂组合: L3 Flow IR  |  极限微操: L1      │
                       └──────────────────────┬──────────────────────┘
                                              │ stdio (MCP Bridge, 点号映射为 __)
┌─────────────────────────────────────────────┴─────────────────────────────────────────────┐
│                                  apps/agent (ResidentRuntime)                             │
│                                                                                           │
│  @mc-agent/mcp         工具面注册、参数校验、ReportMode 裁剪、动态 tools/list_changed     │
│       │                                                                                   │
│       ├──▶ @mc-agent/flow       L3 声明式 Flow IR 解释器、静态校验器、L3 模范蓝图库       │
│       ├──▶ @mc-agent/knowledge  ActionLibrary (版本/在线门禁/回退) + SkillLibrary (文本)  │
│       ├──▶ @mc-agent/stdlib     L2 白盒直觉标准库 (act.work.*/act.inv.*/act.nav.* ...)    │
│       │          │                                                                        │
│       └──────────▼──────────────────────────────────────────────────────────────────────┐ │
│             @mc-agent/kernel    L1 执行内核: BodyLease(AbortSignal) + GuardEngine       │ │
│                                 + IdleReflex + ProgressWatchdog + WatcherManager        │ │
│                                 + L1 原语 (body.motion/hand/window/session + obs/watch) │ │
│                  │                                                                      │ │
│                  ▼                                                                      │ │
│             @mc-agent/world     唯一真相源: WorldStore + EventBus + Live SurfaceShell   │ │
│                                 + HazardRegistry + StateDiffEngine + DiscoveryGraph     │ │
│                                 + ObservationProjector (brief/standard/voxel + HUD)     │ │
│                  │                                                                      │ │
│                  ▼                                                                      │ │
│             @mc-agent/schema    零依赖纯契约 (Ports / Fact / Delta / Guard / FlowIR)    │ │
└──────────────────┬──────────────────────────────────────────────────┬─────────────────────┘
                   │ HTTP + SSE (只读权威)                             │ BodyPort (哑驱动)
                   ▼                                                  ├─────────────────────┐
┌────────────────────────────────────┐                                ▼                     ▼
│  mods/mcagent/src/main (Fabric)    │                ┌──────────────────────┐ ┌────────────────────────┐
│ - 表面壳 + 完整 BlockState 属性     │                │ MineflayerBodyAdapter│ │ ClientModBodyAdapter   │
│ - 掉落物/实体/背包/已开窗口元数据   │                │ (~280 行 JS)         │ │ (TS ~150行 + Java ~600)│
│ - 权威 Raycast + RecipeManager     │                │ 严禁穿墙 + 纯步行     │ │ 持久化 JSON-Lines 长连  │
│ - LevelChunk 级实时 SSE EventStream│                └──────────────────────┘ └────────────────────────┘
└────────────────────────────────────┘                                ▲                     ▲
                                                                      └── 同套 Conformance ──┘

```

### 1.3 Monorepo 目录树

```text
mc-agent/
├── mods/mcagent/
│   ├── src/main/java/com/mcagent/observer/      # 服务端只读观测 Mod (HTTP + SSE, 端口 8765)
│   └── src/client/java/com/mcagent/client/      # 极薄客户端身体驱动 (TCP JSON-Lines, 端口 8766)
├── packages/
│   ├── schema/                                  # 零依赖契约层
│   ├── foundation/                              # HTTP / SSE / Socket / Errors / Config
│   ├── world/                                   # WorldStore / SurfaceShell / Diff / Projector
│   ├── kernel/                                  # BodyLease / Guard / IdleReflex / Watchdog / Watcher / L1
│   ├── stdlib/                                  # L2 白盒标准库 + GlassBoxRunner + ReportFormatter
│   ├── flow/                                    # L3 Flow IR 解释器、校验器、内置模范蓝图
│   ├── knowledge/                               # ActionLibrary + SkillLibrary
│   ├── mcp/                                     # MCP 工具面适配与命名映射
│   └── adapters/
│       ├── observer/                            # WorldPort 实现 (连服务端 Mod)
│       ├── mineflayer/                          # BodyPort 实现 (精简魔改 Mineflayer)
│       └── client-mod/                          # BodyPort 实现 (连客户端 Mod 长连接)
├── apps/agent/                                  # ResidentRuntime + MCP stdio Bridge
└── tests/
    ├── unit/                                    # schema / world / flow / knowledge 纯单测
    ├── conformance/                             # BodyPort 双后端一致性测试
    └── eval/                                    # 实机 benchmark 与独立验收器

```

`mods/mcagent` 的 `src/main` / `src/client` 由 Fabric Loom 的 `splitEnvironmentSourceSets()` 固定，不得改成 `server` / `client`；`packages/*` 的目录名可沿用现有 `contracts` / `execution` / `tasks` / `interfaces/mcp` / `adapters/telemetry` 只做内部重写，正文的目标名仅用于指代。

---

## 2. 服务端只读观测 Mod 升级规范 (`mods/mcagent/src/main`)

### 2.1 核心升级与缺陷修复

1. **消除 `MAX_ITEMS_CAP = 8192` 失效截断**：`/snapshot` 按请求参数 `max_items` 上限提升至 `65536`（仅在 `exposed_only=true` 或带 `block_ids` 时允许高上限），若确实触发截断必须在 `coverage.truncated` 显式置 `true`。属性由独立开关 `include_props` 控制（默认 `false`，只在 `exposed_only=true` 的壳扫描或 voxel 扫描时开启），避免 6 万方块带属性的 JSON 体积。
2. **完整 `BlockState` 属性暴露**：所有方块均附带精简后的 `props`（只序列化非空属性，如 `{ "facing": "north", "half": "top", "lit": "true", "age": "7", "level": "3", "waterlogged": "false" }`）。流体格额外输出权威 `fluid: { amount: 1..8, falling: boolean, source: boolean }`（取自 Mojang `FluidState`：8=源或下落，7..1=流动）。`props.level` 仍作为方块状态的一部分出现，但**流向判定只允许用 `fluid.amount` 梯度**，禁止混用两套刻度。
3. **物品栈与实体元数据**：
* 物品：`{ slot, item, count, damage?, max_damage?, enchants?: Record<string, number>, custom_name?, potion? }`。
* 实体：`{ id, type, pos, vel, yaw, pitch, hp?, max_hp?, hostile, projectile, on_ground, item_drop?: { item, count }, extra?: { baby?, sheared?, profession? } }`。


4. **合法窗口观测（严守非作弊）**：服务端读取 `player.containerMenu`——仅返回玩家**当前已打开窗口**（`containerId == 0` 为玩家背包；`> 0` 为箱子/工作台/熔炉/附魔台/铁砧/村民交易），包含每个槽位的 `menu_slot`、`section`、`inv_index`、光标物品 `carried`，以及窗口可见属性（熔炉 `lit_time`, `lit_duration`, `cooking_progress`, `cooking_total_time`；附魔台 `costs[3], clues[3], levels[3]`；村民 `offers[]`）。未打开的方块容器**绝不提供读取接口**。熔炉那四个原始值在私有 `ContainerData` 里，公开的 `getBurnProgress()` / `getLitProgress()` / `isLit()` 给不出 tick，需一个 `@Accessor("data")` 的只读 mixin 读 `0..3`。
5. **全量块变更捕获与 Mixin 并发修复**：
* 删除 `BlockItemPlaceMixin` 中有重入隐患的实例字段 `mcagent$before`，改用 `ThreadLocal<ArrayDeque<BlockState>>` 栈记录玩家放置归因。
* 新增 `LevelChunkSetBlockMixin`（注入 `LevelChunk#setBlockState`）：凡距离任一在线玩家水平 ≤ 48 格的方块状态变化（含**仅属性变化**如熔炉 `lit: true -> false`、小麦 `age: 6 -> 7`、水流扩散、落沙、爆炸、活塞），全部写入 `EventLog` 并实时推送 SSE！归因表在同 tick 内优先匹配玩家破坏/放置事件以填充 `actor`，其余归为 `actor: "world"`。事件结构体新增 `dimension`（`level.dimension().location()`），同 tick 内同维度同坐标的多次变更合并为一条（保留本 tick **首次** `before` 与**最终** `after`；`before == after` 直接丢弃），防止爆炸/水流冲爆 4096 环形缓冲。
6. **背包与窗口事件的产出**：服务端每 tick 对每个在线玩家的 `Inventory` 与 `player.containerMenu.slots` 做缓存快照对比，槽位或 `carried` 变化即产出 `inventory_changed` / `window_changed` 帧（含 `windowId`、`type`、变化的 `menuSlot` 与前后物品）。这是 `body.window.*` 的权威确认来源，不依赖 S2C 回包。



### 2.2 HTTP & SSE 端点契约（`127.0.0.1:8765`）

| 端点 | 方法 | 用途与返回要点 |
| --- | --- | --- |
| `/health` | `GET` | `{ ok, server_tick, mc, mod_version, event_epoch, event_seq }` |
| `/tags` | `GET` | 官方 `blocks` / `entities` / `items` 标签表（启动后不变，客户端缓存） |
| `/snapshot` | `POST` | 单 tick 原子局部快照。`dimension?` 缺省为玩家当前维度；`want` 支持：`self`, `blocks`, `entities`, `inventory`, `window`；`include_props` 默认 `false`，决定 `blocks` 是否附带 `props`。`self` 增加 `vel`, `air`, `max_air`, `feet_cell`, `eye_height`, `max_hp`, `facing`, `block_light`, `sky_light`, `light`, `in_lava`, `in_water`, `day_time`, `weather`, `biome`, `attack_cooldown`, `window_id`, `window_type`, `effects[]`, `main_hand`, `off_hand` |
| `/events` | `GET` | 游标拉取 `?epoch=E&seq=S&max=N`（断线补齐用）；每条事件带 `dimension` |
| `/stream` | `GET` | **新增 SSE 长连接** (`text/event-stream`)：`self_tick` 每 tick（20Hz）推送，`block_changed` / `entity_delta` / `inventory_changed` / `window_changed` 有变更即推；变更帧带 `dimension` 与 `(epoch, seq)`（`inventory_changed` / `window_changed` 不含 `dimension`）。独立写线程 + 每连接有界队列，慢连接丢帧并置 `reset_required`，不得占用 `HttpApi` 的请求线程池；支撑 TS 侧实时 `SurfaceShell` 与 `≤150ms`（3 tick）Guard 抢占 |
| `/raycast` | `POST` | **新增权威视线检测**：入参 `{ player, target_pos?, face?, max_distance? }`，在服务端线程调用 `level.clip(new ClipContext(from, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, player))`（1.20.1 没有 `clip(Block, Fluid)` 重载）；方块命中后把射线终点截到 `BlockHitResult`，再调 `ProjectileUtil.getEntityHitResult(player, from, clippedTo, aabb, filter, distSqr)` 取视线内最近实体（`level.clip` 本身只返回方块）；返回 `RaycastResult` 的 snake_case 形式 `{ block?, entity?, clear_to_target? }`（见 §3.6），不再另立命中字段 |
| `/recipes` | `POST` | **新增权威配方查询**：入参 `{ item, include_smelting?: boolean, by_ingredient?: boolean }`，读取 `server.getRecipeManager()` 返回所有 2×2 / 3×3 合成配方（含精确槽位布局与 tag 展开）、熔炉/高炉/烟熏炉烧炼配方及标准燃料燃烧 tick 表 |

---

## 3. 零依赖核心契约 (`@mc-agent/schema`)

本包零第三方依赖，定义全系统所有类型与接口。

### 3.1 基础值类型与三值逻辑

```ts
// packages/schema/src/core.ts
export type Vec3 = readonly [number, number, number];
export type Face = 'up' | 'down' | 'north' | 'south' | 'east' | 'west';
export type Hand = 'main' | 'off';
export type Direction =
  | 'north' | 'south' | 'east' | 'west' | 'up' | 'down'
  | 'north-east' | 'north-west' | 'south-east' | 'south-west';

export interface Box { min: Vec3; max: Vec3; }

export interface BlockSpec {
  id: string;                       // 完整注册名，如 "minecraft:oak_stairs"
  props?: Record<string, string>;   // 可选状态属性，如 { facing: "north", type: "bottom" }
  fluid?: { amount: number; falling: boolean; source: boolean }; // 仅流体格（含含水方块）；流向只看它
}

export interface ItemMeta {
  damage?: number;
  maxDamage?: number;
  enchants?: Record<string, number>;
  customName?: string;
  potion?: string;
}

/** 与槽位无关的物品数据：窗口槽位、光标、配方、事件都用它。 */
export interface ItemStackData {
  item: string;
  count: number;
  meta?: ItemMeta;
}

/** 玩家背包唯一索引，0..40：0..8 快捷栏、9..35 主背包、36..39 护甲(脚→头)、40 副手。 */
export interface InvItemStack extends ItemStackData {
  invSlot: number;
}

export type Source = 'authoritative' | 'observed' | 'memory';
export type Tri = true | false | undefined; // Kleene 三值：undefined = unknown

export interface Coverage { loaded: boolean; truncated: boolean; box?: Box; }
export interface Fact<T> { value: T; source: Source; observedTick: number; coverage: Coverage; }
export interface Unknown { readonly unknown: true; readonly reason: string; }
export type MaybeFact<T> = Fact<T> | Unknown;

```

### 3.2 统一槽位索引约定（消除歧义）

* **玩家逻辑背包索引 (`InvSlot`, `0..40`)**：`0..8` = 快捷栏（Hotbar）、`9..35` = 主背包 27 格、`36..39` = 护甲（脚/腿/胸/头）、`40` = 副手。`act.inv.distribute` 与 `obs.inventory` 使用此索引。
* **容器窗口槽位索引 (`MenuSlot`)**：严格对齐原版 `AbstractContainerMenu.slots`（也是 Mineflayer `window.slots` 索引）。`body.window.*` 一律使用 `MenuSlot`。
* 窗口 0（`InventoryMenu`）的确定性换算：`hotbar(0..8) -> 36..44`；`main(9..35) -> 9..35`；`armor(36..39) -> 8,7,6,5`；`offhand(40) -> 45`；`craft_out -> 0`；`craft_in -> 1..4`。
* 任意打开窗口均通过 `WindowState.slots` 明确给出每格的 `{ menuSlot, section, invIndex? }`，TS 层绝不硬编码偏移猜槽位。



```ts
// packages/schema/src/window.ts
export type SlotSection =
  | 'container' | 'craft_in' | 'craft_out' | 'input' | 'fuel' | 'output'
  | 'enchant_item' | 'enchant_lapis' | 'anvil_in1' | 'anvil_in2' | 'anvil_out'
  | 'trade_in1' | 'trade_in2' | 'trade_out'
  | 'armor' | 'main' | 'hotbar' | 'offhand';

export interface WindowSlot {
  menuSlot: number;
  section: SlotSection;
  invIndex?: number;           // 仅玩家侧槽位有值 (0..40)
  stack: ItemStackData | null;
}

export interface WindowState {
  windowId: number;            // 0 = 玩家背包
  type: string;                // "minecraft:inventory" | "minecraft:furnace" | "minecraft:crafting" | ...
  title?: string;
  carried: ItemStackData | null; // 当前光标拿着的物品
  slots: WindowSlot[];
  furnace?: { litTime: number; litDuration: number; cookProgress: number; cookTotal: number };
  enchant?: { options: Array<{ cost: number; clueEnchant?: string; clueLevel?: number }> };
  merchant?: { offers: Array<{ index: number; costA: ItemStackData; costB?: ItemStackData; result: ItemStackData; uses: number; maxUses: number }> };
}

```

### 3.3 L0 身体驱动端口 (`BodyPort`) 与观测端口 (`WorldPort`)

`BodyLease`、L1 工具名与 `BodyPort` 的四个通道严格同构，从接口到工具名不需要任何映射。

```ts
// packages/schema/src/ports.ts
// 只保留双端原生支持的 7 种：drag(mode 5)、double_click(mode 6)、swap_offhand(button 40)
// 在 prismarine-windows 里被断言拒绝或未实现（见 §4.3）
export type ClickMode =
  | 'left' | 'right' | 'shift_left' | 'shift_right'
  | 'swap_hotbar' | 'drop_one' | 'drop_stack';

export interface ControlFlags {
  forward?: boolean; back?: boolean; left?: boolean; right?: boolean;
  jump?: boolean; sprint?: boolean; sneak?: boolean;
}

export interface Receipt {
  accepted: boolean;
  code?: 'ok' | 'cancelled' | 'blocked_by' | 'out_of_reach' | 'no_path' | 'stalled' | 'invalid_window' | 'busy' | 'error';
  detail?: string;
  blocker?: { pos: Vec3; block?: string };
}

export interface ConnectOptions {
  host?: string; port?: number; username?: string; version?: string;
}

export interface BodyState {
  connected: boolean;
  sessionControllable: boolean; // 能否由程序 join/leave（Mineflayer=true, ClientMod=false）；与能否驱动身体无关
  backend: 'mineflayer' | 'client-mod';
  server?: string;
  username?: string;
}

export interface BodyPort {
  readonly motion: {
    aim(target: { yaw: number; pitch: number } | { pos: Vec3 }): Promise<Receipt>;
    steer(controls: ControlFlags, maxTicks: number, opts?: { signal?: AbortSignal }): Promise<Receipt>;
    /** 严禁改地形(canDig=false, canPlace=false)；寻路前必须快速预检，无解立刻返回 no_path */
    walk(pos: Vec3, opts: { range: number; maxNodes?: number; thinkTimeoutMs?: number; signal?: AbortSignal }): Promise<Receipt>;
    /** 在后端 20Hz tick 循环中持续把视角锁在目标实体中心，maxTicks 到、目标消失或 signal/stop() 即返回 */
    track(entityId: number, maxTicks: number, opts?: { signal?: AbortSignal }): Promise<Receipt>;
    /** 最高优先级 1-tick 硬急停：清按键、停步行、停挖掘、松物品使用、取消挂起任务 */
    stop(): Promise<void>;
  };
  // 双端强制先转向绑定视角，严格 LOS，禁止穿墙与自动挖挡路块
  readonly hand: {
    select(slot: number): Promise<Receipt>;
    mine(pos: Vec3, face: Face, opts?: { signal?: AbortSignal }): Promise<Receipt>;
    useBlock(pos: Vec3, face: Face, opts?: { hitUv?: [number, number]; hand?: Hand; sneak?: boolean }): Promise<Receipt>;
    useEntity(entityId: number, opts?: { hand?: Hand; sneak?: boolean }): Promise<Receipt>;
    attack(entityId: number): Promise<Receipt>;
    hold(hand: Hand, maxTicks: number, opts?: { signal?: AbortSignal }): Promise<Receipt>;
  };
  // 1:1 原版容器协议；普通槽位发包后最多等 1 tick，结果槽等更新或超时，
  // 权威确认由服务端 window_changed / inventory_changed 给出（见 §2.1-6）
  readonly window: {
    click(menuSlot: number, mode: ClickMode, hotbar?: number): Promise<Receipt>;
    button(buttonId: number): Promise<Receipt>;
    rename(text: string): Promise<Receipt>;
    trade(index: number): Promise<Receipt>;
    /** 只发关窗包，零策略；光标处理上收到 L1 body.window.close */
    close(): Promise<Receipt>;
  };
  readonly session: {
    state(): Promise<BodyState>;
    /** 不可 join/leave 的后端（client-mod）返回 { accepted:false, code:'error', detail:'session not controllable' } */
    join(opts?: ConnectOptions): Promise<Receipt>;
    leave(): Promise<Receipt>;
    respawn(): Promise<Receipt>;
    chat(message: string): Promise<Receipt>;
    command(cmd: string): Promise<Receipt>;
  };
}

```

### 3.4 统一回报包络：`WorldDelta`、`AmbientHud`、`ReportMode`、`ActionResult` 与 `CompoundActionResult`

```ts
// packages/schema/src/result.ts
export type EffectStatus = 'pass' | 'fail' | 'no_op' | 'ambiguous' | 'unobservable';
export type ControlStatus = 'completed' | 'blocked' | 'interrupted' | 'cancelled' | 'needs_replan';
export type ReportMode = 'detail' | 'compact';

export interface StepTraceEntry {
  phase: string;
  action?: string;
  status: EffectStatus;
  control?: ControlStatus;
  ticks: number;
  detail?: string;
}

export interface WatchAlert {
  watchId: string;
  tick: number;
  policy: 'notify' | 'preempt';
  reason: string;
  data?: unknown;
}

export interface AmbientHud {
  tick: number;
  timeOfDay: string;           // 如 "day 06:40" / "night 21:15"
  weather: 'clear' | 'rain' | 'thunder';
  self: {
    pos: Vec3;                 // 脚底坐标，与 SelfState.pos 同义
    biome: string;
    hp: number; maxHp: number;
    food: number; airPct: number;
    light: number;             // 0..15，已扣昼夜/雷雨衰减的可见亮度，同 SelfState.light
    onGround: boolean;
    held: string | null;       // 如 "minecraft:iron_pickaxe(192/250)"
    windowOpen: string | null; // 如 null 或 "minecraft:furnace#3"
  };
  threats: Array<{ id: number; type: string; dir: Direction; dist: number; hp?: number }>;
  dropsNear: Array<{ id: number; item: string; count: number; dir: Direction; dist: number }>;
  alerts: WatchAlert[];        // 消费式邮箱：本轮返回后清空已投递通知
}

export interface WorldDelta {
  span: { fromTick: number; toTick: number; elapsedMs: number };
  blocks: {
    changes: Array<{ pos: Vec3; before: BlockSpec; after: BlockSpec; actor?: string }>;
    truncated?: { total: number; summary: Record<string, number> };
  };
  inventory: {
    slotDiffs: Array<{ invSlot: number; before: ItemStackData | null; after: ItemStackData | null }>;
    netCounts: Record<string, number>;
  };
  window?: {
    windowId: number;
    type: string;
    slotDiffs: Array<{ menuSlot: number; before: ItemStackData | null; after: ItemStackData | null }>;
    furnace?: WindowState['furnace'];
  };
  drops: {
    spawned: Array<{ id: number; item: string; count: number; pos: Vec3 }>;
    remainingNearby: Array<{ id: number; item: string; count: number; pos: Vec3; dist: number }>;
  };
  entities: {
    damaged: Array<{ id: number; type: string; hpDelta: number }>;
    killed: Array<{ id: number; type: string; pos: Vec3 }>;
  };
  self: {
    movedFrom?: Vec3; movedTo?: Vec3;
    hpDelta: number; foodDelta: number; airTicksDelta: number;
    heldChanged?: { before: string | null; after: string | null };
  };
}

/** L1（obs/body/watch）的返回值：不含 report 相关字段。 */
export interface ActionResult<T = unknown> {
  tool: string;
  effectStatus: EffectStatus;
  controlStatus: ControlStatus;
  controlOnly?: boolean;
  reason?: FailureReason;      // 闭集，定义见 §3.6
  reasonDetail?: string;
  /** 判断依据：每条断言的来源与三态归因；与 effectStatus 正交，必须保留 */
  evidence?: Array<{ claim: string; source: Source; value?: unknown }>;
  attribution?: 'self_confirmed' | 'self_temporal' | 'foreign' | 'unattributed' | 'unknown';
  data?: T;
  delta?: WorldDelta;
  hud: AmbientHud;             // 每次调用必带
}

/** L2/L3（act/flow/lib）的返回值：在基类上追加折叠与阶段信息；接受 report 参数。 */
export interface CompoundActionResult<T = unknown> extends ActionResult<T> {
  reportMode: ReportMode;
  escalatedFrom?: 'compact';   // compact 模式遇错自动升级为 detail 时标出
  failedPhase?: string;
  trace?: StepTraceEntry[];    // detail 模式必带；compact 成功时省略，失败时强制展开
}

```

### 3.5 L3 `Flow IR` 完整 AST

```ts
// packages/schema/src/flow-ir.ts
export type Expr =
  | null | boolean | number | string
  | { var: string }                         // 路径读取，支持 "$cell.pos" 或 { var: "cell.pos" }
  | { array: Expr[] }
  | { object: Record<string, Expr> }
  | { op: '+' | '-' | '*' | '/' | '%' | 'floor' | 'ceil' | 'min' | 'max' | 'abs'
        | '==' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | 'not' | 'coalesce'
        | 'vec_add' | 'vec_sub' | 'vec_scale' | 'dist' | 'offset'
        | 'basis'
        | 'len' | 'at' | 'range' | 'sum' | 'concat' | 'contains'; args: Expr[] }
  | { op: 'map' | 'filter' | 'sort_by'; source: Expr; as: string; expr: Expr; order?: 'asc' | 'desc' }
  | { op: 'grid3d_expand'; origin: Expr; grid: Expr; order?: 'y_asc_nearest' | 'y_asc' | 'y_desc'; skipNull?: boolean }
  // pattern 为 string[][]（字符画）或 number[][]（0 忽略，其余按数字顺序执行）
  | { op: 'grid2d_expand'; origin: Expr; facing: Expr; pattern: Expr; order?: 'numeric' | 'row_major' }
  | { query: QuerySpec };                   // 纯只读世界查询，支持三值逻辑

对象字面量有两种等价写法：显式 `{ object: { ... } }`，或在**不含保留键** `var` / `op` / `query` / `array` / `object` 时直接写裸对象。JSON/YAML 允许裸对象；`Expr` 的类型只描述**规范化后**的形状——求值器与静态校验在进入 `Expr` 前把裸对象改写为 `{ object: ... }`（逐键递归），代码里手工构造 IR 时仍写显式形式。§8.2 的示例用裸对象；保留键与非保留键混用直接拒绝。

// pos = 脚底精确浮点坐标；feet_cell = 整数格；air_ticks / air_pct 对应 SelfState；time_of_day 是 dayTime 的 'day'/'night' 派生串
export type SelfField =
  | 'pos' | 'feet_cell' | 'hp' | 'food' | 'air_ticks' | 'air_pct' | 'on_ground' | 'attack_cooldown'
  | 'window_id' | 'held_item' | 'held_durability_left'
  | 'tick' | 'yaw' | 'pitch' | 'facing'
  | 'in_lava' | 'in_water' | 'block_light' | 'sky_light' | 'light'
  | 'dimension' | 'weather' | 'time_of_day';

export type QuerySpec =
  | { kind: 'self'; field: SelfField }
  | { kind: 'block'; pos: Expr }            // 返回 BlockSpec | unknown
  | { kind: 'match_block'; pos: Expr; expect: Expr } // 返回 Tri（支持 BlockSpec 部分属性匹配）
  | { kind: 'block_prop'; pos: Expr; prop: 'is_solid' | 'is_fluid' | 'is_air' | 'is_hazard' } // 官方碰撞箱 + HazardRegistry
  | { kind: 'crosshair'; maxDist?: Expr }   // 最近一次准星 raycast 的 { pos, face, block }；位置/视角变化后 Unknown
  | { kind: 'inv_count'; item: Expr }       // 返回 number | unknown
  | { kind: 'inv_slot'; invSlot: Expr }     // 返回 InvItemStack | null | unknown
  | { kind: 'window_slot'; menuSlot: Expr } // 返回 WindowSlot | unknown
  | { kind: 'cursor' }                      // 返回 ItemStackData | null
  | { kind: 'find_slot'; scope: 'inv' | 'window_container' | 'window_player'; item?: Expr; empty?: boolean; exclude?: Expr } // window_container 无 invIndex；window_player 有 invIndex；exclude 为槽位集合
  | { kind: 'object_cells'; handle: Expr; surfaceOnly?: boolean }
  | { kind: 'area_cells'; anchor: Expr; size: Expr; offset?: Expr }
  // filter 默认 radius 由调用方给出；inFovDeg 是与玩家视角轴的夹角上限；sortBy 默认 dist，'angle' 即离准星夹角最小优先
  | { kind: 'entities'; filter?: { type?: Expr; hostile?: Expr; radius?: Expr; inFovDeg?: Expr }; sortBy?: 'dist' | 'angle' }
  | { kind: 'nearest_hostile_dist' }
  | { kind: 'hazard_adjacent'; kindFilter?: 'any' | 'lava' | 'fire' | 'fluid' } // kind 由 HazardRegistry 唯一匹配；中心格未知则 Unknown，中心开放时按暴露观测排除不可隐藏的相邻危险
  | { kind: 'entity_alive'; entityId: Expr };

export interface GuardSpec {
  id: string;
  when: Expr;                               // 安全极性：true = 安全；false 触发抢占
  onUnknown?: 'ignore' | 'trip';            // 默认 'trip'（连续 3 tick unknown 才抢占，见 §6.1）
}

export type Stmt =
  | { op: 'let'; name: string; value: Expr }
  | { op: 'call'; action: string; args?: Record<string, Expr>; save?: string; report?: ReportMode }
  | { op: 'seq'; steps: Stmt[] }
  | { op: 'for_each'; source: Expr; as: string; indexAs?: string; body: Stmt[]; onItemFail?: 'abort' | 'continue' | 'retry'; maxRetries?: number }  // 默认 abort / 0（仅 retry 生效，硬上限 3）
  | { op: 'loop'; maxIters: Expr; until?: Expr; body: Stmt[] }
  | { op: 'branch'; cond: Expr; then: Stmt[]; else?: Stmt[]; onUnknown?: 'abort' | 'skip' | 'else' | Stmt[] }  // 默认 abort
  | { op: 'assert'; predicate: Expr; message?: string; retries?: number; onFail?: 'abort' | 'recover'; recover?: Stmt[] }  // 默认 retries 0 / abort；recover 为空时静态校验拒绝
  | { op: 'guard'; invariants: GuardSpec[]; extraInvariants?: Expr; body: Stmt[]; onTrip?: Stmt[] }
  | { op: 'try'; body: Stmt[]; catch?: Stmt[]; finally?: Stmt[] };

export interface FlowProgram {
  name?: string;
  description?: string;
  params?: Record<string, ParamSchema>;   // 闭集，见 §3.6
  preconditions?: Expr[];
  steps: Stmt[];
  postconditions?: Expr[];
  budget?: FlowBudget;          // 缺省见 §8.1 的默认值
}

export interface FlowBudget {
  maxSteps?: number;            // 默认 1000：每条 stmt 进入扣 1
  maxTicks?: number;            // 默认 6000
  maxWallMs?: number;           // 默认 180000
}
// 硬上限 10000 步 / 24000 tick / 600000 ms（ResidentConfig.flowHardLimit）；调用方可在硬上限内调大。

/** 四种单元格构造器（object_cells / area_cells / grid2d_expand / grid3d_expand）的统一输出元素。 */
export interface Cell {
  pos: Vec3;
  spec?: BlockSpec;
  index: number;                // 构造顺序，供 sort_by 缺省排序
}

```

### 3.6 冻结契约附录（B1–B11）

以下类型是全系统唯一版本；`@mc-agent/schema` 之外的模块不得自行增补字段。

```ts
// ---- B1 WorldPort：唯一观测端口（L1/L2 一律经它，不得直连 HTTP） ----
// 线协议一律 snake_case，WorldPort 返回 camelCase；转换只在 adapters/observer 一处完成。
export interface EventCursor { epoch: number; seq: number }

export interface WorldEvent {
  seq: number; tick: number; dimension: string; type: string;
  pos?: Vec3; before?: BlockSpec; after?: BlockSpec; actor?: string;
}

export interface EventPage {
  cursor: EventCursor;
  hasMore: boolean;
  resetRequired?: boolean;
  events: WorldEvent[];
}

export interface TagTable {
  blocks: Record<string, string[]>;
  entities: Record<string, string[]>;
  items: Record<string, string[]>;
}

export interface WorldSnapshot {
  serverTick: number;
  dimension: string;
  self?: SelfState;
  blocks?: Array<{ pos: Vec3; spec: BlockSpec; exposed?: boolean }>;
  entities?: EntityFact[];
  inventory?: InvItemStack[];
  window?: WindowState;
  coverage: Coverage;
}

export interface RaycastResult {
  block?: { pos: Vec3; face: Face; block: BlockSpec; dist: number };
  entity?: { id: number; type: string; pos: Vec3; dist: number };
  clearToTarget?: boolean;        // 仅入参给了 targetPos 时才有值
}

export interface RecipeEntry {
  kind: 'crafting_shaped' | 'crafting_shapeless' | 'smelting' | 'blasting' | 'smoking';
  result: { item: string; count: number };
  requiresTable: boolean;
  width?: number;
  height?: number;
  /** 每个槽位可用的替代物品（tag 已由服务端展开）；`slot` = row * width + col，范围 0..width*height-1 */
  ingredients: Array<{ slot?: number; items: string[]; count: number }>;
  cookingTicks?: number;
}

export interface RecipesResponse {
  recipes: RecipeEntry[];
  fuelTicks: Record<string, number>;
}

export interface RecipeQuery {
  includeSmelting?: boolean;
  byIngredient?: boolean;
}

export type StreamFrame =
  | { kind: 'self_tick'; tick: number; dimension: string; self: SelfState }
  | { kind: 'block_changed'; seq: number; tick: number; dimension: string; pos: Vec3; before: BlockSpec; after: BlockSpec; actor: string }
  | { kind: 'inventory_changed'; seq: number; tick: number; slotDiffs: Array<{ invSlot: number; before: ItemStackData | null; after: ItemStackData | null }> }
  | { kind: 'window_changed'; seq: number; tick: number; window: WindowState }
  | { kind: 'entity_delta'; seq: number; tick: number; dimension: string; spawned: EntityFact[]; updated: EntityFact[]; removed: number[] }
  | { kind: 'stream_reset'; epoch: number; seq: number; reason: string };

export interface WorldPort {
  health(): Promise<{ ok: boolean; serverTick: number; mc: string; modVersion: string; epoch: number; seq: number }>;
  tags(): Promise<MaybeFact<TagTable>>;
  snapshot(req: {
    dimension?: string;           // 缺省 = 玩家当前维度
    scope: { kind: 'box'; min: Vec3; max: Vec3 } | { kind: 'egocentric'; radius: number; height?: number };
    want: Array<'self' | 'blocks' | 'entities' | 'inventory' | 'window'>;
    exposedOnly?: boolean;
    includeProps?: boolean;
    blockIds?: string[];
    maxItems?: number;
  }): Promise<MaybeFact<WorldSnapshot>>;
  events(cursor?: EventCursor, max?: number): Promise<EventPage>;
  /** 20Hz self_tick + 即时变更帧；实现按 (epoch, seq) 断线重连补帧 */
  stream(cursor?: EventCursor, signal?: AbortSignal): AsyncIterable<StreamFrame>;
  raycast(opts?: { targetPos?: Vec3; face?: Face; maxDistance?: number }): Promise<MaybeFact<RaycastResult>>;
  recipes(item: string, opts?: RecipeQuery): Promise<MaybeFact<RecipesResponse>>;
}

// ---- B2/B3/B4/B5/B6/B9 值类型 ----
export type CardinalDir = 'north' | 'south' | 'east' | 'west';

export interface SelfState {
  pos: Vec3;              // 脚底精确浮点坐标 (player.getX/Y/Z)
  feetCell: Vec3;         // [floor(x), floor(y), floor(z)]
  eyeHeight: number;      // 站立 1.62 / 潜行 1.27
  vel: Vec3;
  yaw: number;
  pitch: number;
  facing: CardinalDir;    // 由 yaw 四象限映射，与 basis() 一一对应
  dimension: string;
  biome: string;
  /** 服务器 day time（0..23999 tick）；time_of_day 与 HUD 由它派生。 */
  dayTime: number;
  weather: 'clear' | 'rain' | 'thunder';
  hp: number;
  maxHp: number;
  food: number;
  airTicks: number;       // 原版 0..300
  maxAirTicks: number;    // 原版 300
  airPct: number;         // 0..100 整数 = floor(airTicks / maxAirTicks * 100)，守卫与 HUD 的唯一空气口径
  blockLight: number;     // 0..15，LightLayer.BLOCK@feetCell：判要不要插火把/防刷怪
  skyLight: number;       // 0..15，LightLayer.SKY@feetCell：判是否露天（原版不随昼夜衰减）
  light: number;          // 0..15，getMaxLocalRawBrightness(feetCell)：已扣 skyDarken，HUD 显示用
  onGround: boolean;
  inLava: boolean;
  inWater: boolean;
  attackCooldown: number; // 0..1
  windowId: number;
  windowType: string;
  mainHand: ItemStackData | null;
  offHand: ItemStackData | null;
  effects: Array<{ id: string; amplifier: number; durationTicks: number }>;
}

export interface EntityFact {
  id: number;
  type: string;
  pos: Vec3;              // 实体脚底中心
  vel: Vec3;
  yaw: number;
  pitch: number;
  hp?: number;
  maxHp?: number;
  hostile: boolean;
  projectile: boolean;
  onGround: boolean;
  itemDrop?: { item: string; count: number };
  extra?: { baby?: boolean; sheared?: boolean; profession?: string };
}

export type TagSelector =
  | { kind: 'block'; id: string }
  | { kind: 'tag'; tag: string }
  | { kind: 'any_of'; ids: string[] };

/** 所有目标都有 discriminator `kind`；`relative.from` 缺省为 'self'。 */
export type Target =
  | { kind: 'self' }
  | { kind: 'cell'; pos: Vec3 }            // 允许浮点输入；解析时 floor 成整数格，回报带 resolvedPos
  | { kind: 'object'; handle: string }
  | { kind: 'relative'; from?: string; dir: Direction; steps?: number }
  | { kind: 'block'; match: TagSelector; radius?: number }
  | { kind: 'entity'; id?: number; type?: string; radius?: number };

export type InspectTarget = Target | { kind: 'open_window' };

export interface LookParams {
  detail?: 'brief' | 'standard' | 'voxel';   // 默认 'standard'
  radius?: number;                            // 默认 brief 24 / standard 20 / voxel 5（唯一定义源）
  height?: number;                            // 仅 voxel 使用，默认 3
  focus?: 'general' | 'mining' | 'building' | 'combat' | 'farming';  // 默认 'general'
  filter?: TagSelector;
  maxChars?: number;                          // 缺省随 detail：brief 1200 / standard 3200 / voxel 不限
}

export type WatchSpec =
  | { kind: 'predicate'; predicate: Expr }
  | { kind: 'timer'; afterTicks: number }
  | { kind: 'at_tick'; serverTick: number }
  | { kind: 'any_of'; branches: WatchSpec[] };

/** L3 参数的闭合 Schema：静态校验、运行时入参校验、MCP inputSchema 三者共用。 */
export type ParamSchema =
  | { kind: 'string'; enum?: readonly string[]; description?: string; default?: string; required?: boolean; nullable?: boolean }
  | { kind: 'number' | 'integer'; min?: number; max?: number; description?: string; default?: number; required?: boolean; nullable?: boolean }
  | { kind: 'boolean'; description?: string; default?: boolean; required?: boolean; nullable?: boolean }
  | { kind: 'vec3' | 'cardinal_dir' | 'block_spec' | 'target' | 'guard_spec'; description?: string; default?: unknown; required?: boolean; nullable?: boolean }
  | { kind: 'array'; items: ParamSchema; maxItems?: number; description?: string; default?: unknown[]; required?: boolean; nullable?: boolean }
  | { kind: 'object'; properties: Record<string, ParamSchema>; description?: string; default?: Record<string, unknown>; required?: boolean; nullable?: boolean };

// ---- B11 失败原因闭集 ----
export type FailureReason =
  | 'precondition_failed' | 'effect_not_observed' | 'insufficient_evidence'
  | 'attribution_uncertain' | 'blocked_by_obstacle' | 'out_of_reach' | 'no_path'
  | 'stalled' | 'guard_tripped' | 'reflex_triggered' | 'watch_preempted' | 'stale_intent'
  | 'budget_exceeded' | 'cancelled' | 'backend_error';
```

四条语义冻结：

1. **`basis(facing: CardinalDir)`** 只接受四向正交罗盘，静态校验拒绝斜向输入；表见 §5.2。
2. **`match_block(actual, expect)`**：规范化 `minecraft:` 前缀后 `actual.id === expect.id`；`expect.props` 缺省或为空对象时匹配任意状态；非空时做**严格字符串子集匹配**（`Object.entries(expect.props).every(([k, v]) => actual.props?.[k] === String(v))`），不作隐式数值转换。
3. **`act.block.mine` 与 `act.block.place` 的参数统一为 `target: Target`**；`place` 自行把 `target` 解析成具体 `Vec3`，因此 `{ kind: 'cell', pos: { var: cell.pos } }` 两处通用。`cell` 的 `pos` 允许浮点，解析时统一 `floor` 成整数格，并在回报的 `data.resolvedPos` 里给出实际格。
4. **`QuerySpec` 的未知传播**：所有查询返回 `T | Unknown`。`WorldStore` 未就绪、连续 >10 tick 无 `self_tick`、坐标未加载或超出当前维度壳、`handle` 过期，任一成立即 `Unknown`；`Expr` 算子遇 `Unknown` 一律传播，仅 Kleene `and`/`or` 短路与 `coalesce` 例外。
5. **参数 Schema 的单一展开器**：`packages/mcp` 的纯函数 `paramSchemaToJsonSchema(p): JsonSchema` 是唯一展开器（`vec3 → {type:'array',items:{type:'number'},minItems:3,maxItems:3}`、`cardinal_dir → {type:'string',enum:[north,south,east,west]}`、`block_spec → {type:'object',properties:{id:String,props:Object}}`、`target`/`guard_spec` 同理展开，`nullable: true` 展开为 `{ anyOf: [inner, { type: 'null' }] }`），静态校验、运行时入参校验、MCP `inputSchema` 三处都调它，不得各写一套。
6. **回执码到失败原因的映射**：`Receipt.code` 是驱动回执，`FailureReason` 是回报原因，映射固定为 `blocked_by → blocked_by_obstacle`、`busy → precondition_failed`、`invalid_window → precondition_failed`、`error → backend_error`，其余同名直通。

---

## 4. 双后端极薄驱动规范 (`BodyPort`) 与一致性锁

### 4.1 彻底删除的旧代码

* **ClientMod 删除**：`ProductionTasks.java`（650 行）、`ClientReads.java`（170 行）、`Digger.java` 中的 `breakThrough` 挖穿逻辑、`WalkTask.java` 中的 `allowModify` 与 `digger` 耦合、`Nav.java` 中的 `allowModify` 分支。
* **Mineflayer 删除**：`craft`、`smelt`、`enchant`、`anvilCombine`、`trade`、`digBlockingBody`、`digStaircase`、`raycast`、`lookupRecipe`、`worldInfo`、`containerContents`、`canReach`、`canSee`、`sleep(800)`。

### 4.2 `ClientModBodyAdapter` 通信协议升级（消除 HTTP 阻塞）

将 `ControlHttp.java` 替换为 `ControlSocketServer.java`（本地 `127.0.0.1:8766` TCP JSON-Lines 单连接，支持并发帧）：

* **上行帧（TS → Java）**：
* `{ "id": 12, "op": "motion.walk", "args": { "pos": [10,64,5], "range": 1 } }` —— `op` 是 `BodyPort` 的通道方法名，不是 L1 工具名（`target` 由内核解析后下发）
* `{ "id": 0, "op": "motion.stop" }` —— **带外最高优先级**，无需等待前一个任务完成，立刻投递 `mc.execute(() -> dispatcher.cancelActive())`，1 tick 内释放全部按键与挖掘进度。


* **下行帧（Java → TS）**：
* 进度心跳（可选）：`{ "id": 12, "event": "progress", "moved": 3 }`
* 终态回执：`{ "id": 12, "receipt": { "accepted": true, "code": "ok" } }`



Java 侧总代码量压减到 ~600 行，仅保留 5 个类：`ClientControllerMod`、`ControlSocketServer`、`ControlDispatcher`（单槽 + 立刻取消）、`ControlledInput`、`BodyOps`（纯步行 `PureNav` + `PureWalkTask` + 单块严格 LOS `SingleDigger` + 瞬时点击/交互）。

### 4.3 `MineflayerBodyAdapter` 精简魔改要点（~280 行）

1. **严格 LOS 禁穿墙 `body.hand.mine(pos, face)**`：
* 计算 `face` 中心点 `faceCenter`，先 `await bot.lookAt(faceCenter, true)` 并等 1 tick。
* 调用 `bot.world.raycast(eyePos, unitDir, 4.5)` 校验首个命中方块是否为 `pos`；若命中其他方块，**立刻返回 `{ accepted: false, code: 'blocked_by', blocker: { pos: hitPos, block: hitBlock.name } }**`。
* 仅挖掘 `pos` 单块，监听 `body.motion.stop()` 信号随时调用 `bot.stopDigging()`。
* 本地射线是**物理防线**（飞行中 1 tick 出现新方块时拦截），服务端 `/raycast` 预检是权威；任一层报 `blocked_by` 即直接失败，不存在"以哪层为准"的歧义。

2. **铁笼化纯步行 `body.motion.walk(pos, opts)**`：
* 固定 `moves.canDig = false; moves.allow1by1towers = false; moves.allowParkour = false; moves.canOpenDoors = false`。
* 先同步调用 `bot.pathfinder.getPathTo(moves, goal, opts.thinkTimeoutMs ?? 300)` 做 **Fail-Fast 预检**：若 `res.status !== 'success'` 立刻返回 `{ accepted: false, code: 'no_path' }`，绝不盲走。
* 行进中监听 `body.motion.stop()` 信号，触发立即 `bot.pathfinder.stop(); bot.clearControlStates()`。

3. **协议级 `body.window.click`（仅 7 种原生模式）**：
* 只封装双端原生支持的 7 种：左键 `0,0`、右键 `1,0`、Shift `0,1`（shift_left）、Shift 右键（`1,1`，shift_right）、交换快捷栏 `hotbar,2`、丢 1 个 `0,4`、丢整组 `1,4`。
* **不提供 `drag`（mode 5）、`double_click`（mode 6）、`swap_offhand`（button 40）**：`prismarine-windows` 的 `acceptClick` 对 `mouseButton > 8` 直接断言失败，`dragClick` / `doubleClick` 是 `assert.ok(false, 'unimplemented')`；副手装备改由 L2 用三次左键完成（见 §7.2-2）。
* 普通槽位发包后最多等 1 tick（50ms）节流；`craft_out` / `trade_out` / `anvil_out` 这类服务端计算槽才等待槽位更新（1 tick 起步，超时视为无变化）。**权威确认不在 S2C 回包**：1.17+ 服务端用客户端预测的 `changedSlots` 更新 `remoteSlots`，预测一致时根本不下发 `set_slot` / `window_items`，确认一律读服务端 `window_changed` / `inventory_changed`。
* 铁砧改名走 `name_item` 帧，字段是 `name`（1.20.1 的 `protocol.json` 里包名就是 `name_item`；mineflayer 的 `anvil.js` 已有同样写法），客户端侧发 `ServerboundRenameItemPacket`；不要按 Mojang 类名写成 `rename_item` / `itemName`。

4. **20Hz 锁头跟踪 `body.motion.track(entityId, maxTicks)`**：
* 每个 tick 读实体最新坐标，`bot.lookAt(entityCenter, true)` 一 tick 一次，全程不发任何跨层调度。
* `abort` 信号、`body.motion.stop()` 或实体消失即退出，返回 `{ accepted: true, code: 'ok' | 'cancelled' }`。

### 4.4 双后端一致性测试套件 (`tests/conformance/body-port.conformance.ts`)

所有测试用例参数化运行在 `[MineflayerBodyAdapter, ClientModBodyAdapter]` 上，必须双端全绿：

| 用例 | 输入 | 强制一致断言（由服务端只读 Mod 判定） |
| --- | --- | --- |
| `C1_no_wall_mining` | 隔一堵石头墙调 `body.hand.mine(behindWallPos, face)` | 返回 `accepted: false, code: 'blocked_by'`，墙与目标块均未受损 |
| `C2_abort_preemption` | 发起长距离 `body.motion.walk` / 挖黑曜石，200ms 后发 `body.motion.stop()` | 原调用 ≤150ms 内返回 `code: 'cancelled'`，玩家速度归零且不再破坏方块 |
| `C3_precision_slab` | `body.hand.use_block(pos, 'north', { hitUv: [0.5, 0.8] })` 放半砖 | 服务端 `BlockState.type === "top"`（上半砖）；`hitUv: [0.5, 0.2]` 放出 `"bottom"` |
| `C4_pure_walk_no_dig` | 目标被 1 格泥土墙彻底封死，调 `body.motion.walk` | ≤500ms 内返回 `code: 'no_path'`，零方块被破坏 |
| `C5_window_precision` | 背包 64 石头，依次 `left` 拿起、`right` 在 3 个目标格各点一次、`left` 放回 | 服务端背包精确呈现 `61 / 1 / 1 / 1`，光标为空 |

---

## 5. 统一世界引擎与观测抽象层 (`@mc-agent/world`)

### 5.1 核心类设计

1. **`EventBus`**（进程内类型化发布/订阅总线）：
* 订阅 `WorldPort.stream()`（SSE 长连接，断线自动用 `(epoch, seq)` 重连补帧，若 `reset_required` 则触发全量重同步）。命名映射固定：线协议 `reset_required` ↔ TS 字段 `resetRequired` ↔ EventBus 事件名 `'stream_reset'`，不再新增别名。
* 广播事件：`self_tick`、`block_changed`、`inventory_changed`、`window_changed`、`entity_delta`、`stream_reset`。


2. **`WorldStore`**（唯一内存状态源，挂在 `ResidentRuntime` 实例上）：
* 持有：`self: Fact<SelfState>`、`inventory: Fact<InvItemStack[]>`、`window: Fact<WindowState>`、`entities: Map<number, EntityFact>`、`tags: TagTable`、`shells: Map<string, SurfaceShell>`（按维度隔离，活跃壳 = `shells.get(self.value.dimension)`）、`discoveries: Map<string, DiscoveryGraph>`。
* 只读能力只有三个出口：`raycast()`、`recipes()`、`scanExtended()`（半径超出当前壳时的单次 `/snapshot`）。三者都封装 `WorldPort`；L2 **不得**直接访问 `WorldPort` 或 HTTP。
* **`SurfaceShell` 真正投入使用**：每个维度一个壳，维护以玩家为中心 `r=24`（水平）、`h=±16` 的暴露表面壳（`Map<string, ExposedCell>`，含 `BlockSpec` 与暴露面法向 `Face[]`）。由 `EventBus` 的 `block_changed` 就地更新 3×3×3 邻域，跨区块边界自动平移补前沿。**读取边界固定**：半径 ≤ 24 的 `obs.look` / `TerrainPlanner` / `GuardEngine` 只读内存壳（零 HTTP）；半径 > 24（如显式 `radius: 32`）必须经 `WorldStore.scanExtended()` 发一次 `exposed_only=true` 的 `/snapshot`，并在结果里标 `extended: true`。


3. **`HazardRegistry`**（全系统唯一危险判定）：
* 基于服务端官方 Tag（`minecraft:fire`, `minecraft:campfires`, `minecraft:wither_immune` 排除等）+ 明确流体/伤害块集合（`lava`, `flowing_lava`, `magma_block`, `cactus`, `powder_snow`, `sweet_berry_bush`），统一提供 `isHazard(spec)`、`isFluid(spec)`、`fluidFlowDir(shell, pos)`。`fluidFlowDir` 只按服务端 `fluid.amount` 的梯度算，不读 `props.level`。本类是危险判定的唯一实现：`QuerySpec` 的 `block_prop: 'is_hazard'` 直接调用它，不产生服务端请求。


4. **`StateDiffEngine`**：
* 提供 `checkpoint(): StateCheckpoint`（从 `WorldStore` 读当前 `eventSeq`，不另存游标；捕获背包、窗口、实体血量、自身状态与 8 格内掉落物的快照）。
* 动作结束调用 `diff(cp: StateCheckpoint): WorldDelta`，零重复代码产出唯一标准 `WorldDelta`。
* 现有 `packages/execution/src/contract/engine.ts:16-17` 的两个模块级 `let`（`changeCursor`、`changeBaselineReady`）必须迁入该实例，遵守 §1.1-7。


5. **`ObservationProjector`（观测中间抽象层）**：
* 负责将 `WorldStore` 的原始表面壳投影为三档 LOD 视图 + 伴随式 HUD：
* **`buildHud(alerts): AmbientHud`**：每次工具返回强制附带，严格控制在 `maxChars` 默认 600 字符内（HUD 预算的唯一出处；`threats` 仅限 12 格内敌对/投射物/紧邻危险块，`dropsNear` 仅限 8 格内），超出按该优先级裁剪并标 `omitted`。
* **`projectLook(params: LookParams)`**：
* `detail = 'brief'`（默认半径见 §3.6；与壳对齐，零参调用零 HTTP）：按 8 罗盘扇区 + `up/down` 聚合地貌高度差、主地表方块、流体/洞口、重要资源（矿/树/功能块/生物）计数，`maxChars` 缺省 1200（见 §3.6）。
* `detail = 'standard'`（**默认档位**，半径见 §3.6）：
* **背景显著性折叠**：将出现频次最高且非任务焦点的普通地形块（如 `stone`, `dirt`, `grass_block`, `deepslate`, `netherrack`）折叠为 1 行 `backgroundSummary`，绝不逐块输出。
* **语义对象聚合**：对其余暴露块做连通分量聚合（按 `focus` 权重排序，如 `mining` 优先 `#ores`+岩浆+洞穴，`farming` 优先耕地/作物/水源，`building` 优先人造块/容器，`combat` 优先实体/掩体）。
* 每个对象附带便宜 Affordance：`{ handle, label, anchor, size, dir, edgeDist, bbox, touchable, losHint, needTool, haveTool, stateSummary?, hazardsAdjacent? }`，其中 `anchor` 是该对象最近的暴露格、`bbox` 是精确包围盒，二者直接可作几何施工的锚点。
* 受 `maxChars` 硬预算控制（默认值唯一定义在 §3.6 `LookParams`），超出自动截断低显著性尾部并标 `omittedCount`。


* `detail = 'voxel'`（默认半径/高度见 §3.6）：裁剪 3D 字符层切片（`.` 空气、`#` 埋藏实心、`@` 自己、字母按 `legend` 映射、水/岩浆标出流向或 `level`），另附一张**稀疏 `stateOverrides` 表**（只列具有非默认属性的关键格，如楼梯朝向、半砖上下、门开关、作物 `age`）；流体格标 `fluid.amount` 与由它算出的流向。


* **`projectInventory(detail: 'summary' | 'slots')`**：默认 `summary`（物品总数 + 快捷栏 0–8 + 装备 + 带耐久/附魔工具）；`slots` 返回 `InvItemStack[]`，`invSlot` 覆盖 0..40。



### 5.2 精确锚点坐标的获取

执行层与组合层必须分开看：

* **L0/L1 执行层**：**必须**是精确整数坐标 `[x, y, z]`，Minecraft 是离散体素世界，挖掘/放置落点不能模糊。
* **LLM / L3 组合层**：**绝不需要也不应该让 LLM 手算几十个方块的绝对坐标**。LLM 只需要提供 **"1 个锚点坐标 `origin` + 1 个朝向 `facing`"**，图形本身全部用相对坐标 `(u, v)` 或 `(fwd, right, up)` 表达，运行时由 Flow IR 自动投影成精确绝对坐标。

那这"1 个锚点"的准确坐标怎么获取？四条无作弊路径，全部严格基于表面可见，零透视：

1. **`obs.raycast()`**：直接返回准星正对着的那个方块的精确 `{ pos: [x,y,z], face, block }`。这是对应"对着前面那面墙"最自然的方式——准星指着哪，锚点就在哪。IR 内等价形式为 `{ kind: 'crosshair' }`。该查询读取最近一次显式准星采样，不自行触发新射线；位置、视角或方块证据变化后为 Unknown，未命中的缓存只证明当次 `maxDistance` 内为空。
2. **`obs.look(detail="standard")`**：每个聚合对象的 `anchor`（最近暴露格）与 `bbox: [min, max]` 本身就是精确坐标（如一堵墙的 `bbox.min` 直接当左下角锚点）。
3. **`obs.look(detail="voxel")`**：带 `origin` 与逐层字符格，任意格坐标即 `origin + [dx, dy, dz]`。
4. **相对自身派生**：用 `{ query: { kind: 'self', field: 'feet_cell' } }` + `basis(self.facing)` 推出"我正前方 2 格的地面"作为锚点（整型格点，不拿浮点 `pos` 参与格点运算），连 `obs.look` 都不用多调一次。

`basis(facing)` 的冻结表（`+X` 东、`+Y` 上、`+Z` 南，`right = fwd × up`，`up = (0,1,0)` 恒定）：

| facing | yaw | fwd | right |
| --- | --- | --- | --- |
| `north` | 180 | `(0,0,-1)` | `(1,0,0)` |
| `east` | 270 | `(1,0,0)` | `(0,0,1)` |
| `south` | 0 | `(0,0,1)` | `(-1,0,0)` |
| `west` | 90 | `(-1,0,0)` | `(0,0,-1)` |

`basis` 只接受 `CardinalDir` 四向，斜向输入由静态校验拒绝（见 §3.6 冻结 1）。

---

## 6. L1 执行内核 (`@mc-agent/kernel`)

### 6.1 核心运行时组件（类设计）

抢占仲裁表（唯一）：**P0** 用户 `body.motion.stop` / 内核安全底线 / `IdleReflex`，无条件抢占 P1–P3；**P1** Flow 作用域 `guard`，抢占 P2/P3、不抢 P0；**P2** `watch`（`policy:'preempt'`），抢占 P3；**P3** 正常 L1/L2/L3 动作与自身 `ProgressWatchdog`，同级互斥（返回 `busy`）。

1. **`BodyLease`（可抢占独占身体锁）**：
```ts
export class BodyLease {
  private current: { id: string; priority: number; controller: AbortController; done: Promise<void> } | null = null;
  /**
   * 获取身体控制权。P0 Reflex/急停 > P1 guard > P2 watch.preempt > P3 普通动作。
   * 抢占时先触发 current.controller.abort(reason)，并调用 body.motion.stop() 等待其干净退出。
   */
  async acquire<T>(
    priority: 0 | 1 | 2 | 3,
    label: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  /** 全系统唯一抢占入口：Guard/IdleReflex/Watcher 一律走它，禁止各自调 bodyPort.motion.stop() */
  preempt(priority: 0 | 1 | 2 | 3, reason: FailureReason, detail?: string): Promise<void>;
}

```


2. **`GuardEngine`（嵌套作用域 + 实时抢占）**：
* 维护一个 `GuardScope[]` 栈：栈底为**内核级安全底线**，与 `GuardSpec` 同一安全极性（`true` = 安全），默认 `self.hp > 4`、`!self.in_lava`、`self.air_pct > 20`，阈值只从 `ResidentConfig` 读一份；Flow 的 `guard` 只能在该基线上收紧，不能放宽。
* 求值只由 `EventBus` 驱动（`self_tick` 20Hz + 即时 `block_changed`/`entity_delta`），不设独立轮询定时器；`GuardSpec` 不再有 `pollMs`。
* 一旦任一活跃 `GuardSpec` 求值为 `false`，走 `bodyLease.preempt(1, 'guard_tripped')` 并 abort 当前任务，不等动作自然返回。`unknown` 默认按 `'trip'` 处理，但连续 3 tick 仍 `unknown` 才真正抢占；只有显式 `onUnknown:'ignore'` 的局部非致命守卫跳过。


3. **`IdleReflex`（不时停思考空窗期守卫）**：
* 当 `BodyLease` 空闲（LLM 正在思考）时自动激活。
* 监听 `EventBus`：若突发致命威胁（掉进岩浆/着火、苦力怕进入 4.5 格、受到伤害且有近身敌对），以 `bodyLease.preempt(0, 'reflex_triggered')` 加 `P0` 优先级立刻执行确定性微反射（如：往安全方向 `body.motion.steer` 撤出 2–3 格、若副手/快捷栏有盾则 `body.hand.hold('off')` 举盾、或往脚下倒水桶），并将 `reflexEpoch++` 及动作记录写入 `alerts`。
* **陈旧意图拦截**：每个从 MCP 进来的非防御类动作，若检测到 `IdleReflex` 在上一次工具返回后触发过位移/掉血，直接以 `controlStatus: 'blocked', reason: 'stale_intent'` 拦截并返回最新 `hud` 和 `alerts`，避免 LLM 基于旧世界快照执行自杀指令。`'reflex_triggered'` 只用于这次 `bodyLease.preempt` 与 `hud.alerts` 记录，**从不作为 `ActionResult.reason` 返回**；执行中保命走内核 P0 的 `'guard_tripped'`。


4. **`ProgressWatchdog`（统一进度驱动看门狗）**：
```ts
export class ProgressWatchdog {
  constructor(
    private readonly store: WorldStore,
    private readonly opts: { stallTicks: number; maxTicks: number; mode: 'motion' | 'mine' | 'window' | 'generic' },
  ) {}
  /**
   * 绑定到 AbortController。订阅 EventBus：
   * - motion: 距离上次锚点位移 >= 0.45 格即刷新 lastProgressTick
   * - mine:   目标块消失或持续挖掘进度变化即刷新
   * - window: 窗口槽位或 carried 变化即刷新
   * 连续 (curTick - lastProgressTick) > stallTicks -> bodyLease.preempt(3, 'stalled')
   * 总耗时 > maxTicks -> bodyLease.preempt(3, 'budget_exceeded')
   * 只由 EventBus 驱动，不设独立定时器；只能中止自身 lease
   */
  attach(controller: AbortController): () => void;
}

```


5. **`WatcherManager`（后台异步世界监视器）**：
* 管理 `watch.add(id, spec, policy)` 注册的持久监视器，支持：
* `predicate` 监视（如 `block(furnacePos).props.lit == "false"`、`block(cropPos).props.age == "7"`、`self.time_of_day == "day"`）；
* `timer` 监视（精确按 `serverTick >= targetTick` 触发，如烧 4 个铁 = `startTick + 800`）；
* `any_of` 组合监视（如 `timer(800) OR furnace.lit == false`，谁先到触发谁并自动撤除该一次性 Watcher！）。
* `predicate` 只有求值为 `true` 才触发；`unknown` 不触发、等下一次事件重算（监视器不是安全守卫，安全由 `GuardEngine` 负责）。


* `policy: 'notify'` 写入 `alerts` 邮箱随下次工具返回带给 LLM；`policy: 'preempt'` 走 `bodyLease.preempt(2, 'watch_preempted')` 打断当前动作并交还控制权。默认 `policy = 'notify'`、`once = true`。
* 同一时钟也驱动 `motion.steer` / `hand.hold` 的 `until` 判定：每收到 `self_tick` 或相关变更帧求值一次，命中即在 P3 内自行停止；`until` 是继续条件而非安全条件，未知时继续直到 `ticks` 到期。



### 6.2 L1 原子动作全表（命名空间 `obs.* / body.motion.* / body.hand.* / body.window.* / body.session.* / watch.*`）

| 动作名 | 核心参数 | 语义与断言规则 |
| --- | --- | --- |
| `obs.look` | `{ detail?: 'brief'|'standard'|'voxel', radius?, height?, focus?, filter?, maxChars? }` | 默认值见 §3.6 `LookParams`；不占身体锁 |
| `obs.inventory` | `{ detail?: 'summary'|'slots' }` | 默认 `detail='summary'` |
| `obs.inspect` | `{ target: InspectTarget }` | 查看单目标全量状态/6面LOS/当前打开窗口所有槽位与属性 |
| `obs.raycast` | `{ maxDistance?: number }` | 准星所指方块的精确 `{ pos, face, block }` 与实体；几何施工的唯一"我指着哪"入口 |
| `obs.recipes` | `{ item, includeSmelting?: boolean }` | 返回权威配方并自动对照背包计算 `missing` |
| `obs.memory` | `{ query?, kind?, radius?, includeStale? }` | 读取 `DiscoveryGraph`（明确标 `source: 'memory'`） |
| `body.motion.aim` | `{ target: Vec3 | { yaw, pitch } | Target }` | `controlOnly: true` |
| `body.motion.steer` | `{ controls: ControlFlags, ticks?: number, until?: Expr }` | `ticks` 默认 100（5 秒）防无限运行；底层 20Hz 输入驱动；`until` 由内核监听 `EventBus` 命中即 `stop()`；跑酷/搭桥基石 |
| `body.motion.walk` | `{ target: Target, range?: number }` | 纯步行（调 `BodyPort.motion.walk`，严禁改地形）+ `ProgressWatchdog` |
| `body.motion.track` | `{ entityId: number, ticks?: number, until?: Expr }` | `ticks` 默认 100；20Hz 闭环锁头跟踪实体；受 `GuardEngine` 与 `AbortSignal` 实时抢占 |
| `body.motion.stop` | `{}` | 立即调用 `BodyPort.motion.stop()` |
| `body.hand.select` | `{ slot: 0..8 }` | 切换快捷栏 |
| `body.hand.mine` | `{ pos: Vec3, face?: Face }` | 内核先调 `WorldStore.raycast()` 确认合法 LOS 与最佳暴露面，再调 `BodyPort.hand.mine`；**禁穿墙、禁自动挖挡路块**；权威校验 `block@pos == air` |
| `body.hand.use_block` | `{ pos: Vec3, face?: Face, hitUv?: [number, number], hand?: Hand, sneak?: boolean }` | 精细右键方块（半砖上下、楼梯朝向、潜行贴箱放块、开窗、去皮、锄地、骨粉、倒水） |
| `body.hand.use_entity` | `{ entityId: number, hand?: Hand, sneak?: boolean }` | 右键实体（喂食、剪毛、挤奶、骑乘、开交易） |
| `body.hand.attack` | `{ entityId: number }` | 单次挥击（先 `aim` 到实体中心） |
| `body.hand.hold` | `{ hand?: Hand, ticks?: number, until?: Expr }` | `ticks` 默认 100；按住使用（吃/喝/拉弓/举盾），`until` 满足或 `ticks` 到即松手 |
| `body.window.click` | `{ menuSlot: number, mode: ClickMode, hotbar?: number }` | 原版协议单次槽位点击（7 种原生模式）；普通槽位等 1 tick，结果槽等更新或超时；权威校验读服务端窗口事件 |
| `body.window.button` | `{ buttonId: number }` | 点击窗口按钮（附魔/切石/织布） |
| `body.window.rename` | `{ text: string }` | 铁砧重命名 |
| `body.window.trade` | `{ index: number }` | 选择村民交易项 |
| `body.window.close` | `{ onCursorFull?: 'abort' \| 'drop' }` | 光标非空时先尝试 `window.click` 归位；无空位则按 `onCursorFull`（默认 `'abort'`）放弃或丢弃，再调 `BodyPort.window.close()`（该端口只发关窗包） |
| `watch.add` | `{ id: string, spec: WatchSpec, policy?: 'notify'|'preempt', once?: boolean }` | 注册后台异步监视器 |
| `watch.remove` / `watch.list` | `{ id? }` | 管理监视器 |
| `watch.await` | `{ ids?: string[], until?: Expr, maxTicks: number, guards?: GuardSpec[] }` | 受安全监视保护的主动等待 |
| `body.session.chat` / `body.session.command` / `body.session.respawn` / `body.session.join` / `body.session.leave` | 同原生命周期 | 连接与元操作 |

---

## 7. L2 白盒直觉标准库 (`@mc-agent/stdlib`)

### 7.1 核心框架：`GlassBoxRunner` 与 `ReportFormatter`

所有 L2 动作都用纯 TypeScript 编写，**只能调用 L1 动作与 `WorldStore`**；禁止直接碰 `BodyPort`、`WorldPort` 或 HTTP。统一通过 `GlassBoxRunner` 执行：

```ts
// packages/stdlib/src/runner.ts
export interface L2Context {
  kernel: Kernel;
  store: WorldStore;
  signal: AbortSignal;
  /** 记录一个带计时的透明阶段；子步骤失败自动标出 failedPhase */
  phase<T>(name: string, fn: () => Promise<{ ok: boolean; value?: T; detail?: string; effectStatus?: EffectStatus; controlStatus?: ControlStatus }>): Promise<T>;
}

/** formatReport 的输入：尚未按 report 模式裁剪的完整执行结果。 */
export interface RawExecutionResult<T = unknown> extends ActionResult<T> {
  failedPhase?: string;
  trace?: StepTraceEntry[];
}

export function formatReport<T>(raw: RawExecutionResult<T>, requestedMode: ReportMode = 'detail'): CompoundActionResult<T> {
  const isCleanSuccess =
    (raw.effectStatus === 'pass' || raw.effectStatus === 'no_op') &&
    raw.controlStatus === 'completed';

  // 核心契约：默认 detail；compact 成功时裁剪，失败/中断/模糊时强制自动升级为 detail
  if (requestedMode === 'compact' && isCleanSuccess) {
    return {
      tool: raw.tool,
      effectStatus: raw.effectStatus,
      controlStatus: raw.controlStatus,
      reportMode: 'compact',
      evidence: raw.evidence,
      attribution: raw.attribution,
      data: raw.data,
      delta: raw.delta ? compactDelta(raw.delta) : undefined, // 仅留 netCounts / 汇总计数，剥离逐格明细
      hud: raw.hud,
    };
  }

  return {
    tool: raw.tool,
    effectStatus: raw.effectStatus,
    controlStatus: raw.controlStatus,
    reason: raw.reason,
    reasonDetail: raw.reasonDetail,
    evidence: raw.evidence,
    attribution: raw.attribution,
    failedPhase: raw.failedPhase,
    reportMode: 'detail',
    ...(requestedMode === 'compact' ? { escalatedFrom: 'compact' as const } : {}),
    data: raw.data,
    trace: raw.trace,
    delta: raw.delta,
    hud: raw.hud,
  };
}

```

### 7.2 L2 标准动作清单与精确实现规约（全部带 `report?: 'detail' | 'compact'`，默认 `'detail'`）

1. **`act.nav.goto`** `{ target: Target, range = 1.5, allowMine = false, allowBridge = false, maxSteps = 64, report = 'detail' }`（`maxSteps` 是宏观路径段数上限，不是格数）
* **Phase 1 (`pure_walk`)**：优先尝试 `body.motion.walk(pos, range)`（零破坏）。成功直接返回。
* **Phase 2 (`terrain_nav`)**：仅当 Phase 1 返回 `no_path` 且 `allowMine || allowBridge` 为真时，才启用 `@mc-agent/stdlib` 里唯一的 `TerrainPlanner`（在当前维度 `SurfaceShell` 上跑有界 3D A*，上限 4000 节点，避开 `HazardRegistry` 危险块与流体；单次下落 ≤ 1 格、上台阶 ≤ 1 格）。它把路径切成"纯步行段 + 挖块 + 垫块"三类，逐段调 `body.motion.walk` / `body.hand.mine` / `body.hand.use_block`；`TerrainPlanner` 无解即最终 `no_path` 并附 `blocker`（含 `fluidFlowDir`），绝不空转。
* **极端地形边界（Fail-Fast）**：若规划阶段被流体（如逆向水流）、悬崖或预算耗尽阻断，**绝不空转**，立刻返回 `controlStatus: 'blocked'` + `blocker: { pos, block, fluidFlowDir? }`，交还 LLM 用 `obs.look(detail='voxel')` + `body.motion.steer` 或填水策略处理。

2. **`act.inv.equip`** `{ item: string | TagSelector, dest?: 'hand' | 'offhand' | 'head' | 'chest' | 'legs' | 'feet', bestForBlock?: string, report = 'detail' }`
* 读 `WorldStore.inventory`（支持选最佳挖掘工具，自动跳过耐久为 1 的工具若可选）。
* 若在快捷栏 `0..8` 且 `dest === 'hand'`，直接 `body.hand.select(slot)`（0 延迟）；否则通过 `body.window.click(..., 'swap_hotbar')` / `'shift_left'` 完成。`dest === 'offhand'` 在窗口 0 用标准三步左键：拿起源格 → 点 `menuSlot=45` → 若光标仍有换下的旧物就点回源格。权威断言按 `dest` 分流：`hand` → `self.value.mainHand`，`offhand` → `self.value.offHand`，`head/chest/legs/feet` → `WorldStore.inventory.value` 的 `invSlot 39/38/37/36`。

3. **`act.inv.distribute`** `{ item: string, layout: Array<{ slot: number; count: number }>, clearOthers?: boolean, report = 'detail' }`
* **精准解决 36 格任意指定组合分配**。
* 参数 `slot` 为玩家逻辑格 `0..35`（内部确定性映射为窗口 0 的 `menuSlot`：`slot < 9 ? 36 + slot : slot`）。
* 阶段：校验总数充足 → 确保 `windowId === 0`（若开着别的窗口先 `body.window.close`）→ 在 `try/finally` 内：先处理当前已超过目标数的格（拿起多余），再遍历欠缺格（`body.window.click('left')` 整组放入、`body.window.click('right')` 每次 1 件；不提供 drag，见 §3.3）→ `finally` 保证光标剩余物品安全放回空位 → 权威断言：`WorldStore.inventory.value` 的 `invSlot 0..35` 与布局逐格精确匹配，且 `WorldStore.window.value.carried === null`。
* 点击预算：以 Phase 3 验收的 64 块石头为例，最坏 1 次拿起 + 64 次右键 = 65 次点击；普通槽位不等回包、按 1 tick 节流，约 3 秒。一般情形随目标件数线性增长。

4. **`act.block.mine`** `{ target: Target, autoApproach = true, allowModifyApproach = false, breakThrough = false, equipBest = true, report = 'detail' }`
* 解析目标并权威确认非空气 → 若距离 > 4.5 且 `autoApproach` 则调 `act.nav.goto(range: 3.5)` → `act.inv.equip({ bestForBlock })` → 调 `WorldStore.raycast()` 检查 LOS（权威，见 §3.6）：
* 直接可见 → `body.hand.mine(pos, bestFace)`。
* 被遮挡且 `breakThrough = true` → 先循环挖掉挡路块（最多 4 块且拒绝挖危险/流体相邻块），再挖目标。
* 被遮挡且 `breakThrough = false` → 立刻返回 `blocked_by_obstacle`。


* 权威验证 `block@pos == air`，结果中显式附带附近新生成的掉落物列表。


5. **`act.block.place`** `{ target: Target, block: BlockSpec, autoApproach = true, replaceExisting = false, report = 'detail' }`
* 先把 `target` 解析成具体 `Vec3`（`{ kind: 'cell' }` 与 `act.block.mine` 通用）；若当前已匹配 `BlockSpec` 直接报 `no_op`。
* 若目标非空气且 `replaceExisting = true` 先调 `act.block.mine`；否则报 `blocked_by_obstacle`。
* 自动检测玩家自身碰撞箱是否占据目标格（若是则先 `act.nav.goto` / `body.motion.steer` 退开 1 格！避免"站在目标格里放不下去"的经典坑）。
* 计算合法参考邻块、放置面 `face`、`hitUv`（半砖看 `block.props.type`，楼梯/活板门看 `block.props.half`；`bottom` 取 `0.2`、`top` 取 `0.8`；根据 `block.props.facing` 自动调整站位或朝向）、`sneak`（若参考块是箱子/熔炉/工作台自动 `sneak: true` 防止误开界面）。
* `act.inv.equip` → `body.hand.use_block` → 权威断言 `match_block(pos, block)`。

6. **`act.work.craft`** `{ item: string, count = 1, table?: Target, autoPlaceTable = false, report = 'detail' }`
* 阶段 1 (`plan_recipe`)：调 `WorldStore.recipes()` 取权威配方，交给 `@mc-agent/world` 的唯一纯函数 `planRecipe(recipes, inventory, item, count)` 选配方并算迭代次数 `times = ceil(count / yield)` 与是否需要 3×3；`obs.recipes` 与 `act.work.craft` 共用这一个函数，不得各算一遍。
* 阶段 2 (`acquire_table`)：若需 3×3，优先找 `table` 参数或 6 格内可见 `crafting_table` 并 `act.nav.goto(range: 3.5)`；若无且 `autoPlaceTable = true` 且背包有工作台，自动在身旁空地调 `act.block.place`。
* 阶段 3 (`open_and_craft`)：若用工作台则 `body.hand.use_block` 开窗并等 `windowId > 0`。在 `try/finally` 内：逐次用 `body.window.click` 精确摆料（**不调 Mineflayer `bot.craft**`，完全由 TS 按槽位协议点击；普通槽位 1 tick 后继续，结果槽等 `WorldStore.window` 更新，支持大批量一次放多组再 `shift_left` 取输出槽 0！）→ `finally` 归位光标并 `body.window.close`。
* 阶段 4 (`verify`)：权威背包增量校验，部分合成报 `ambiguous` 绝不报 `pass`。

7. **`act.work.smelt_load` & `act.work.smelt_take`**（**彻底异步化，绝不阻塞死等**）
* **`act.work.smelt_load`** `{ target: Target, input?: { item, count }, fuel?: { item, count }, watchId?: string, report = 'detail' }`：
* `act.nav.goto(range: 3.5)` → `body.hand.use_block` 开炉 → 读权威 `obs.inspect({ target: { kind: 'open_window' } })` **看清炉内现状**（已有原料/燃料/成品及 `litTime`）。
* **智能处理存量与冲突**：若炉内已有不同原料且未空，拒绝盲放并返回现状；若已有同种原料，只补缺口（或按显式 `mode: 'add' | 'ensure_at_least'`）。
* 用 `body.window.click` 放入精确数量的 `input`（`section='input'`）与 `fuel`（`section='fuel'`）→ `try/finally` 关窗。
* 若传入 `watchId`（或默认自动生成）：按 `RecipeEntry.cookingTicks`（熔炉 200，高炉/烟熏炉 100）与待烧数量 `N` 算理论完成 tick（`now + N * cookingTicks`），通过 `watch.add` 注册**复合异步监视器**：
`when: timer(N * 200) OR block(furnacePos).props.lit == "false"`。
* **立即返回并释放身体**！若燃料只够烧 1.5 个却放了 4 个铁，15 秒后 `LevelChunkSetBlockMixin` 推送 `lit: true -> false`，Watcher 毫秒级触发通知 `"furnace went dark early (fuel exhausted)"`。


* **`act.work.smelt_take`** `{ target: Target, takeOutput = true, takeInput = false, takeFuel = false, report = 'detail' }`：接近 → 开炉 → `body.window.click(outputSlot, 'shift_left')` → 关窗 → 返回精确取出的物品与炉内剩余状态。


8. **其余全领域 L2 动作**（同一白盒模式）：
* **`act.inv.transfer`**：`{ target, items: Array<{ item, count?, metaFilter? }>, direction: 'deposit' | 'withdraw', report }`（支持按耐久/附魔过滤，如"只取满耐久钻镐"）。
* **`act.farm.till`** / **`act.farm.plant`** / **`act.farm.harvest`**：接近 → 自动换锄头/种子 → `body.hand.use_block` → 断言 `farmland` / 作物 `age`。
* **`act.inv.collect`** `{ radius = 8, filter?, maxPickups = 16, report }`：从 `WorldStore.entities` 过滤掉落物（含物品名与数量）；对每个掉落物先做短预算 `body.motion.walk`（近处 ≤2.5 格允许轻量 `body.motion.steer` 靠近）；**不可达的掉落物立刻跳过并列入 `data.unreachableDrops**`，绝不卡死。
* **`act.work.enchant`** / **`act.work.anvil`** / **`act.work.trade`**：全部用 `body.hand.use_block/use_entity` + `body.window.click/button/rename/trade` + `body.window.close` 组合；因为服务端 Mod 已暴露附魔/耐久/改名元数据，**全部升级为真正可权威验证的 `state_effect` 动作**（告别 `controlOnly` 妥协）。



---

## 8. L3 声明式组合引擎与知识库 (`@mc-agent/flow` & `@mc-agent/knowledge`)

### 8.1 `FlowEvaluator` 与 `StaticValidator`

* **静态校验（零执行）**：在 `flow.validate` 与 `flow.define` 时检查：所有 `action` 是否存在于 L1/L2/已激活 L3、所有 `loop` 是否声明 `maxIters`、变量引用作用域合法性、禁止无界递归（最大嵌套深度 8）、`basis` 只接受四向、声明 `onFail:'recover'` 时必须给 `recover`、`for_each.maxRetries` ≤ 3、`params` 必须是 `ParamSchema` 闭集且能被 `paramSchemaToJsonSchema` 无损展开、`extraInvariants` 求值结果必须是 `GuardSpec[]`。
* **变量与三值求值**：`ExprEvaluator(expr, vars, store)` 全面支持 `$var.nested.field` 动态绑定到世界查询参数中（修复旧版 `evalPredicate` 无法读取循环变量 `vars` 的硬伤）。
* **抢占与清理保证**：
* `guard` 语句进入时先求值 `extraInvariants`（若有），与静态 `invariants` 合并后一起 `GuardEngine.pushScope(...)` 压栈，`finally` 中出栈；若运行中被该 scope 触发抢占，捕获 `GuardTrippedError`，自动切换到一个独立短预算上下文执行可选的 `onTrip` 应急步骤（如后退/倒水），然后返回 `controlStatus: 'interrupted'` 及已完成的子步统计。
* `try / finally` 中的 `finally` 块即使在被抢占或失败后也以最小安全预算执行（例如归位光标、关闭容器窗口）。


五类条件机制的三值真值表（唯一）：

| 机制 | `true` | `false` | `unknown`（默认） |
| --- | --- | --- | --- |
| `preconditions` | 继续 | 拒绝（`precondition_failed`） | 拒绝（`insufficient_evidence`） |
| `postconditions` | `pass`（满足 `pass ⇒ changed`） | `fail`（`effect_not_observed`） | `unobservable`（`insufficient_evidence`） |
| `guard` | 安全 | 立即 P1 抢占（`guard_tripped`） | 3 tick 宽限后抢占；`onUnknown:'ignore'` 才跳过 |
| `assert` | 通过 | 按 `retries` 重试后走 `onFail` | 视同不满足，`unobservable` + `onFail`，不静默放行 |
| `branch` | `then` | `else`（缺省空步） | `abort`（`unobservable`）；可显式 `'skip'` |

**总预算**：`flow.run` 与所有 `lib.*` 调用都受 `FlowBudget` 约束，缺省 `maxSteps 1000` / `maxTicks 6000` / `maxWallMs 180000`；超任一上限立刻终止循环，返回 `effectStatus:'unobservable'`、`controlStatus:'interrupted'`、`reason:'budget_exceeded'`，并附已完成部分的进度。默认值见 §3.5；调用方可在 `ResidentConfig.flowHardLimit`（默认 `10000` 步 / `24000` tick / `600000` ms）以内调大，超出硬上限按硬上限截断并告警。

* **Report 折叠**：`flow.run` 同样接受 `report?: 'detail' | 'compact'`。`compact` 模式下，大循环（如放 64 个方块）成功的迭代折叠为统计摘要，失败的那一次迭代自动展开完整 `detail` 轨迹。

### 8.2 预置模范 L3 动作库（声明式 JSON/YAML，同时作为项目内置标准范例）

以下全部以 `FlowProgram` 声明式资产存放在 `packages/flow/stdlib-flows/` 中，覆盖要求的所有玩家高阶领域。内置模范库固定占 `lib.std.*`，Agent 自建动作只能落 `lib.agent.*`：

1. **`lib.std.blueprint3d`**（接收 `origin` + 三维数组 `grid[y][z][x]`，按 `y` 升序逐格目标条件化放置 + 逐格权威 `assert` + 全程 `guard` 监视血量/敌对/岩浆/建材充足）：
```yaml
name: lib.std.blueprint3d
params:
  origin: { kind: vec3, required: true }
  grid:                                      # BlockSpec[][][]（null 跳过）
    kind: array
    required: true
    items:
      kind: array
      items:
        kind: array
        items: { kind: block_spec }
  extraGuards: { kind: array, items: { kind: guard_spec }, default: [] }
steps:
  - op: let
    name: cells
    value: { op: grid3d_expand, origin: { var: origin }, grid: { var: grid }, order: y_asc_nearest, skipNull: true }
  - op: guard
    invariants:
      - { id: hp_safe, when: { op: '>=', args: [{ query: { kind: self, field: hp } }, 8] } }
      - { id: no_hostile, when: { op: '>', args: [{ query: { kind: nearest_hostile_dist } }, 6] } }
      - { id: no_lava, when: { op: '==', args: [{ query: { kind: hazard_adjacent, kindFilter: lava } }, false] } }
    extraInvariants: { var: extraGuards }
    body:
      - op: for_each
        source: { var: cells }
        as: cell
        onItemFail: abort
        body:
          - op: branch
            cond: { query: { kind: match_block, pos: { var: cell.pos }, expect: { var: cell.spec } } }
            then: []   # 目标条件化：已满足直接跳过，支持中断后续建
            else:
              - op: call
                action: act.block.place
                args: { target: { kind: 'cell', pos: { var: cell.pos } }, block: { var: cell.spec }, autoApproach: true, replaceExisting: true }
                report: compact
              - op: assert
                predicate: { query: { kind: match_block, pos: { var: cell.pos }, expect: { var: cell.spec } } }
                retries: 1
                onFail: abort

```


2. **`lib.std.mine_cluster`**：`guard(无相邻岩浆 & 无近身敌对 & 血量>=8)` + `for_each(object_cells(handle))` → `act.block.mine(breakThrough: true)` → `act.inv.collect`。
3. **`lib.std.staircase_down`**：见下例，下行 1×3 楼梯隧道。
4. **`lib.std.farm_cycle`**：遍历耕地区域 → 成熟作物（`age == 7`）收割 + 拾取 → 补耕地（`act.farm.till`）+ 补种（`act.farm.plant`）。
5. **`lib.std.wood_strip`**：`for_each(object_cells(logHandle))` → `act.inv.equip(axe)` → `body.hand.use_block` → 断言变为 `stripped_*`。
6. **`lib.std.smelt_pipeline`**：对多台熔炉列表均匀分摊原料与燃料，依次调 `act.work.smelt_load` 并挂异步 Watcher。
7. **`lib.std.parkour_jump`**：`body.motion.aim` → `body.motion.steer({ forward: true, sprint: true }, until: edge)` → `body.motion.steer({ forward: true, sprint: true, jump: true }, until: on_ground)` → 断言落点。
8. **`lib.std.combat_melee`**：`guard(hp >= 6)` + `loop(until: !entity_alive)` → `body.motion.walk(range: 2.8)` → 等待 `attack_cooldown >= 0.92` → 可选跳劈（`body.motion.steer(jump)`）→ `body.hand.attack`。

**`lib.std.staircase_down`** 是"不透视表面壳 + 禁穿墙 LOS + Guard 实时抢占"的黄金用例。以下行 1×3 楼梯隧道为例（每步向前 1 格、向下 1 格，留 3 格净高防止磕头），它严格满足不透视与禁穿墙：

* 玩家初始脚部在空气格 `origin`，面朝水平单位向量 `fwd`。
* 第 `k` 步的目标脚部格为 `p_k = origin + k * fwd - k * up`。
* 玩家此时稳稳站在 `p_{k-1}`（上一级台阶），按**严格从上到下剥洋葱顺序**挖掘 `p_k` 所在列的 3 格：
1. 先挖 `p_k + 2*up`（头顶净空）：它紧贴 `p_{k-1} + up` 的空气，**已暴露、有清晰视线**；
2. 再挖 `p_k + 1*up`（胸口）：紧贴 `p_{k-1}` 的空气，**已暴露、有清晰视线**；
3. 再挖 `p_k + 0*up`（新台阶脚位）：上一步刚把 `p_k + 1*up` 挖成空气，所以它的顶面**瞬间暴露进入 `SurfaceShell**`，且从玩家眼部 `(0.5, y+1.62)` 到它顶面中心 `(1.5, y)` 的射线完全无遮挡！
4. **防踏空/防岩浆关键步**：挖掉 `p_k` 后，下一级地板 `floor = p_k - up` 立刻暴露进入 `SurfaceShell`。**在迈步之前**，先用 `block_prop(floor, 'is_solid')` 检查：如果底下是洞穴空气或流体（水/岩浆），立刻调 `act.block.place(floor, cobblestone)` 垫脚，再执行 `body.motion.walk(p_k, range=0.4)` 走下去！
5. **周期插火把**：每隔 8 格（`k % 8 == 0`）在侧壁放一根火把。

```yaml
name: lib.std.staircase_down
params:
  facing:   { kind: cardinal_dir, required: true }     # 挖掘方向，如 "east"
  targetY:  { kind: integer, required: true }          # 目标高度，如 -58
  maxSteps: { kind: integer, default: 128 }
  floorBlock: { kind: string, default: "minecraft:cobblestone" }
steps:
  - op: let
    name: b
    value: { op: basis, args: [{ var: facing }] }
  - op: let
    name: cur
    value: { query: { kind: self, field: feet_cell } }
  - op: guard
    invariants:
      - { id: hp_safe,      when: { op: '>=', args: [{ query: { kind: self, field: hp } }, 10] } }
      - { id: no_hostile,   when: { op: '>',  args: [{ query: { kind: nearest_hostile_dist } }, 6] } }
      - { id: no_lava_near, when: { op: '==', args: [{ query: { kind: hazard_adjacent, kindFilter: lava } }, false] } }
    body:
      - op: loop
        maxIters: { var: maxSteps }
        until: { op: '<=', args: [{ op: at, args: [{ query: { kind: self, field: feet_cell } }, 1] }, { var: targetY }] }
        body:
          - op: let
            name: nextFeet
            value: { op: vec_add, args: [{ var: cur }, { op: vec_sub, args: [{ var: b.fwd }, { var: b.up }] }] }
          # 1. 严格自上而下剥离 3 格，保证每格均已暴露且无穿墙 LOS
          - op: for_each
            source: { array: [2, 1, 0] }
            as: dy
            body:
              - op: let
                name: cell
                value: { op: vec_add, args: [{ var: nextFeet }, { op: vec_scale, args: [{ var: b.up }, { var: dy }] }] }
              - op: branch
                cond: { query: { kind: block_prop, pos: { var: cell }, prop: is_air } }
                then: []
                else:
                  - op: assert
                    predicate: { op: '==', args: [{ query: { kind: block_prop, pos: { var: cell }, prop: is_fluid } }, false] }
                    message: "fluid ahead in tunnel"
                    onFail: abort
                  - op: call
                    action: act.block.mine
                    args: { target: { kind: cell, pos: { var: cell } }, autoApproach: false, breakThrough: false, equipBest: true }
                    report: compact
          # 2. 防踏空检查：新台阶地板若悬空或为流体，先垫方块再走下去
          - op: let
            name: floorPos
            value: { op: vec_sub, args: [{ var: nextFeet }, { var: b.up }] }
          - op: branch
            cond: { query: { kind: block_prop, pos: { var: floorPos }, prop: is_solid } }
            then: []
            else:
              - op: call
                action: act.block.place
                args: { target: { kind: 'cell', pos: { var: floorPos } }, block: { id: { var: floorBlock } }, autoApproach: false }
                report: compact
          # 3. 稳步走下这一级，并更新 cur
          - op: call
            action: body.motion.walk
            args: { target: { kind: cell, pos: { var: nextFeet } }, range: 0.45 }
          - op: let
            name: cur
            value: { var: nextFeet }

```

**2D 图形破坏**支持两种范式：解析式图形（棋盘、矩形边框、圆形 `du*du + dv*dv <= r*r`、斜线）用 `range` + `filter` + `sort_by` 直接算出来，顺序（从上到下、从左到右、由中心向外螺旋）由 `sort_by` 一行决定；模板式图形（任意不规则 2D 像素图）传 `string[][]`（如 `"#.#.#."`）或编号顺序矩阵 `number[][]`（`0` 忽略，`1, 2, 3...` 按数字顺序破坏），由 `grid2d_expand` 按编号排序后直接送给 `for_each`。网格状隔一破一的竖墙即：

```yaml
name: lib.agent.checkerboard_wall
params:
  origin: { kind: vec3, required: true }         # 墙面左下角精确坐标（获取方式见 §5.2）
  facing: { kind: cardinal_dir, required: true } # 玩家面向的罗盘方向，如 "north"
  width:  { kind: integer, default: 6 }
  height: { kind: integer, default: 6 }
steps:
  - op: let
    name: b
    value: { op: basis, args: [{ var: facing }] } # { fwd, right, up }
  # 第一轮破 (r + c) % 2 == 0，第二轮破 (r + c) % 2 == 1
  - op: for_each
    source: { array: [0, 1] }
    as: parity
    body:
      - op: for_each
        source: { op: range, args: [0, { var: height }] }
        as: r
        body:
          - op: for_each
            source: { op: range, args: [0, { var: width }] }
            as: c
            body:
              - op: branch
                cond: { op: '==', args: [{ op: '%', args: [{ op: '+', args: [{ var: r }, { var: c }] }, 2] }, { var: parity }] }
                then:
                  - op: let
                    name: pos
                    value:
                      op: vec_add
                      args:
                        - { var: origin }
                        - { op: vec_add, args: [{ op: vec_scale, args: [{ var: b.right }, { var: c }] }, { op: vec_scale, args: [{ var: b.up }, { var: r }] }] }
                  - op: call
                    action: act.block.mine
                    args: { target: { kind: cell, pos: { var: pos } }, autoApproach: true, breakThrough: false }
                    report: compact

```

物理边界：假设墙底与脚齐平（高 `y..y+5`，宽 6 格）：玩家眼高 `y+1.62`，交互触及 4.5 格，站地面最高可够到 `y+6.12`，所以沿墙根水平移动即可全覆盖；如果墙高于 6 格，才需要垫脚。

**动态实体闭环跟踪**（找面前的蝙蝠 → 持续瞄准 1 秒 → 换下一只）：连续跟踪必须下沉到后端 20Hz tick 循环里跑，跨层调度 + Socket 往返 + 快照延迟会让准星永远追在蝙蝠屁股后面。`body.motion.track` 只做锁头，不做任何策略；选目标由 `entities` 查询完成：

```yaml
name: lib.agent.bat_track
steps:
  - op: let
    name: bats
    value:
      query:
        kind: entities
        filter: { type: "minecraft:bat", radius: 16, inFovDeg: 90 }
        sortBy: angle
  - op: for_each
    source: { var: bats }
    as: bat
    onItemFail: continue   # 某只蝙蝠飞出加载区或飞到身后，跳过切下一只
    body:
      - op: call
        action: body.motion.track
        args: { entityId: { var: bat.id }, ticks: 20 } # 20 ticks = 1.0 秒连续 20Hz 锁头

```

如果要每 1 秒"动态重新找一只没瞄过的面前蝙蝠"（防止列表在 1 秒后过期），套一层 `loop(maxIters: 5)` + `let seen = []` + `filter(bats, !contains(seen, id))` 即可，同样全部是纯数据组合。

### 8.3 知识库 (`@mc-agent/knowledge`)

保留原有已验证优秀设计：

* **`ActionLibrary`**：管理 Agent 自主定义/迭代的 L3 动作。强状态机 `draft -> active -> superseded / broken / retired`，纯在线门禁阈值在此冻结：`minUses = 3`、`minPassRate = 0.6`、`recentWindow = 5`、`minRecentPassRate = 0.6`、`regressions <= repairs`；连续 2 次失败或回归自动置 `rollbackRequired`。
* **`SkillLibrary`**：纯文本方法论/踩坑笔记（`skill.write / list / read`），按需检索注入，不进工具表。

---

## 9. 常驻进程、MCP 桥接与工具面 (`apps/agent` & `@mc-agent/mcp`)

### 9.1 工具命名规范与 MCP 映射

* 顶层只允许 7 个固定根节点，看到第一段前缀即可确定所属层级、是否抢占身体锁与回报契约：

| 顶层根 | 层级 | 语法格式 | 身体锁 | 职责与契约 |
| --- | --- | --- | --- | --- |
| **`obs`** | 观测层 | `obs.<verb>` | 不占锁 | 服务端只读 Mod 投影（零副作用，多档 LOD） |
| **`watch`** | L1 异步层 | `watch.<verb>` | 不占锁 | 后台异步世界监视器（仅 `watch.await` 挂起等待） |
| **`body`** | **L1 具身层** | `body.<channel>.<verb>` | 独占 | **严格 3 段，1:1 映射 `BodyPort**`；单步原语、无隐式寻路、无黑盒策略 |
| **`act`** | **L2 标准层** | `act.<domain>.<verb>` | 独占 | **严格 3 段**；TS 白盒一键动作，统一支持 `report: detail/compact`（失败自动升 `detail`） |
| **`flow`** | **L3 引擎层** | `flow.<verb>` | 按需 | Flow IR 解释、静态校验，以及 L3 动作库生命周期管理 |
| **`lib`** | **L3 动作库** | `lib.<scope>.<name>` | 独占 | **仅存放已激活的可调用 L3 动作**（`lib.std.*` 内置模范库 / `lib.agent.*` 自建库），支持 `report` |
| **`skill`** | 文本层 | `skill.<verb>` | 不占锁 | 纯文本方法论/踩坑笔记（不可执行） |

* 动态注册的 L3 动作把 `params` 经 `paramSchemaToJsonSchema` 展开为 MCP `inputSchema`，`required` 字段集中进顶层 `required[]`。
* 内部代码、Flow IR、日志一律用点号（如 `body.hand.mine`）；MCP 协议桥（`packages/mcp`）对外暴露时仅做唯一可逆映射 `.` ↔ `__`（如 `body__hand__mine`、`act__work__craft`、`lib__std__blueprint3d`），绝不出现第二套别名。

### 9.2 完整 MCP 工具面总览（分层清晰，零冗余）

| 命名空间 | 暴露工具 | 定位 |
| --- | --- | --- |
| `obs.*` | `obs.look` / `obs.inventory` / `obs.inspect` / `obs.raycast` / `obs.recipes` / `obs.memory` | 观测中间层（带默认值与多档 LOD） |
| `body.motion.*` | `body.motion.aim` / `body.motion.steer` / `body.motion.walk` / `body.motion.track` / `body.motion.stop` | L1 运动与视角 |
| `body.hand.*` | `body.hand.select` / `body.hand.mine` / `body.hand.use_block` / `body.hand.use_entity` / `body.hand.attack` / `body.hand.hold` | L1 手部微操 |
| `body.window.*` | `body.window.click` / `body.window.button` / `body.window.rename` / `body.window.trade` / `body.window.close` | L1 协议级槽位微操 |
| `watch.*` | `watch.add` / `watch.remove` / `watch.list` / `watch.await` | 异步世界监视器 |
| `body.session.*` | `body.session.join` / `body.session.leave` / `body.session.respawn` / `body.session.chat` / `body.session.command` | 身体生命周期与元操作 |
| `act.nav.*` / `act.block.*` / `act.inv.*` / `act.work.*` / `act.farm.*` | `act.nav.goto`、`act.block.mine`、`act.block.place`、`act.inv.equip`、`act.inv.distribute`、`act.inv.collect`、`act.inv.transfer`、`act.work.craft`、`act.work.smelt_load`、`act.work.smelt_take`、`act.work.enchant`、`act.work.anvil`、`act.work.trade`、`act.farm.till`、`act.farm.plant`、`act.farm.harvest` | **L2 白盒直觉标准库**（LLM 日常主力，统一 `report: detail/compact`） |
| `flow.*` | `flow.run`、`flow.validate`、`flow.define`、`flow.list`、`flow.inspect`、`flow.test`、`flow.promote`、`flow.rollback`、`flow.retire` | L3 编排、校验与动作库生命周期 |
| `lib.*` / `skill.*` | `lib.std.*`（§8.2 的 8 个内置动作）、`lib.agent.<name>`、`skill.write` / `skill.list` / `skill.read` | 已激活 L3 动作与文本技能 |
| *(动态注册)* | 所有 `active` 状态的 L3 动作（如 `lib.std.blueprint3d`、`lib.std.mine_cluster` 及 Agent 自建 `lib.agent.*`） | 与内置工具同级调用，变更时发 `tools/list_changed` |

### 9.3 `ResidentRuntime` 实例装配（零全局变量）

```ts
// apps/agent/src/runtime.ts
export class ResidentRuntime {
  readonly eventBus: EventBus;
  readonly worldStore: WorldStore;
  readonly diffEngine: StateDiffEngine;
  readonly projector: ObservationProjector;
  readonly bodyLease: BodyLease;
  readonly guardEngine: GuardEngine;
  readonly idleReflex: IdleReflex;
  readonly watcherManager: WatcherManager;
  readonly kernel: Kernel;
  readonly flowEvaluator: FlowEvaluator;
  readonly actionLibrary: ActionLibrary;
  readonly skillLibrary: SkillLibrary;
  readonly registry: ToolRegistry;

  constructor(
    readonly worldPort: WorldPort,
    readonly bodyPort: BodyPort,
    readonly config: ResidentConfig,
  ) {
    this.eventBus = new EventBus(worldPort);
    this.worldStore = new WorldStore(worldPort, this.eventBus);
    this.diffEngine = new StateDiffEngine(this.worldStore, this.eventBus);
    this.projector = new ObservationProjector(this.worldStore);
    this.bodyLease = new BodyLease(bodyPort);
    this.guardEngine = new GuardEngine(this.worldStore, this.eventBus, this.bodyLease);
    this.watcherManager = new WatcherManager(this.worldStore, this.eventBus, this.bodyLease);
    this.idleReflex = new IdleReflex(this.worldStore, this.eventBus, this.bodyLease, bodyPort);
    this.kernel = new Kernel(this);
    this.actionLibrary = ActionLibrary.load(config.actionsPath);
    this.skillLibrary = SkillLibrary.load(config.skillsPath);
    this.flowEvaluator = new FlowEvaluator(this);
    this.registry = buildToolRegistry(this);
  }

  async start(): Promise<void> {
    // 调用方已先监听 MCP socket；bootstrap 与连接都在后台，慢启动不得拖住 socket。
    await this.worldStore.bootstrap();   // 拉取 /tags 与初始快照
    this.eventBus.start();               // 建立 SSE 流
    this.guardEngine.start();
    this.watcherManager.start();
    this.idleReflex.start();
  }

  async stop(): Promise<void> {
    this.idleReflex.stop();
    this.watcherManager.stop();
    this.guardEngine.stop();
    this.eventBus.stop();
    await this.bodyPort.motion.stop().catch(() => {});
    await this.bodyPort.session.leave?.().catch(() => {});
  }
}

```

---

## 10. Clean-Slate 重构落地顺序与验收门

按依赖严格自底向上一次性重做，每个阶段都有硬验收，绝不留死代码和临时胶水：

1. **Phase 1 — 契约与服务端 Mod 升级**
* 实现 `@mc-agent/schema` 与 `@mc-agent/foundation`，含补齐后的 `Expr` 算子（`%`、`basis`、`vec_scale`、`grid2d_expand`）与 `QuerySpec` 查询（`crosshair`、`entities`、`block_prop` 及扩充的 `self` 字段），并按 §3.6 冻结全部契约类型（`WorldPort`/`WorldSnapshot`/`Target`/`WatchSpec`/`LookParams`/`FailureReason`）。
* 升级 `mods/mcagent/src/main`：补齐 `BlockState`、物品/实体/已开窗口元数据、`/raycast`、`/recipes`、`LevelChunkSetBlockMixin` + `/stream` SSE，修复 `BlockItemPlaceMixin` 并发隐患；`EventLog` 加 `dimension` 与同 tick 合并；每 tick 对比 `inventory`/`containerMenu` 产出 `inventory_changed`/`window_changed`；熔炉 `ContainerData` accessor；`/raycast` 用 `ClipContext`。
* 同步迁移存量资产：`.mc-agent/actions.json`（2 个动作引用旧原子名）、`prompts/mc-agent-system.md`（旧工具名）、`tests/semantics/client-mod-adapter.test.ts` 与两个契约测试。
* 验收：单测验证 SSE 实时推送熔炉 `lit: true -> false` 与半砖 `BlockState`。

2. **Phase 2 — 世界引擎、内核与双薄驱动**
* 实现 `@mc-agent/world`（活 `SurfaceShell`、`StateDiffEngine`、`ObservationProjector`）与 `@mc-agent/kernel`（`BodyLease`、`GuardEngine`、`IdleReflex`、`ProgressWatchdog`、`WatcherManager`、L1 原语）。
* 重写精简 `MineflayerBodyAdapter` 与 `mods/mcagent/src/client`（TCP JSON-Lines + 删光 `ProductionTasks`/`ClientReads`）。
* 验收：运行 `tests/conformance/` 全部 5 组一致性用例，**双后端全绿**（特别是禁穿墙、1-tick 抢占（含 `body.motion.track` 被 `body.motion.stop()` 打断）、精准半砖与精准槽位点击）。

3. **Phase 3 — L2 白盒标准库与 L3 Flow IR**
* 实现 `@mc-agent/stdlib`（含 `GlassBoxRunner` + `detail/compact` 自动升级）与 `@mc-agent/flow` + 预置 8 个模范 L3 动作。
* 验收四大专项测试：
1. **`act.inv.distribute`**：64 个石头精准分解到 36 格任意非均匀组合，服务端背包 100% 匹配且光标为空。
2. **`lib.std.blueprint3d`**：含半砖与楼梯朝向的 3D 蓝图逐格建造并断言；中途人为刷怪/放岩浆验证 Guard 实时抢占中断，清除威胁后重跑断点续建通过。
3. **异步熔炉**：炉内放 4 铁矿 + 1 原木，Bot 立刻去砍树；原木烧尽后 `hud.alerts` 在 1 秒内收到熄火通知，补煤并取齐 4 铁锭。
4. **`report: compact` 升级**：`act.work.craft` 成功时返回极简结果，人为挡住工作台时自动升级返回完整 `detail` 轨迹与 `failedPhase`。



4. **Phase 4 — 端到端实机复测**
* 接入 `apps/agent` 与 `@mc-agent/mcp`，复跑 S1「从零到钻石」全链路与 benchmark 套件，在无死锁、无空转、无穿墙作弊条件下端到端验收通过。
