# mc-agent v2 架构与详细实现规范

---

## 1. 设计不变量、分层总览与依赖图

### 1.1 硬不变量

1. **观测收敛与非作弊**：服务端只读 Mod (`mods/mcagent/src/main`) 是**唯一权威观测源**。严禁透视未暴露方块（仅扫描与空气/流体相邻的表面壳）；严禁偷看未打开容器的内部槽位（窗口状态仅在玩家实际打开该容器时可读）；服务端 Mod 绝不修改世界。
2. **客户端驱动零探针**：彻底删除客户端所有只读方法（`ClientReads.java` 与 Mineflayer 读方法），`raycast`、`recipes`、`window`、`worldInfo` 全部由服务端只读 Mod 权威提供。
3. **双后端零业务漂移**：同时保留 `mineflayer`（无头评测主力）与 `client-mod`（真实客户端/未来视觉接缝），但二者均退化为实现同一套 `BodyPort` 的哑驱动，严禁在驱动层写合成/熔炼/挖穿/安全策略。
4. **全系统唯一 IR**：只有 L3 编排层存在声明式 `Flow IR`；L0 是薄接口 `BodyPort`，L1/L2 是普通 TypeScript 实现（全仓只写一份）。
5. **不时停实机语义**：LLM 思考期间世界继续运行；由常驻进程内的 `EventBus`、`GuardEngine`（实时抢占）和 `IdleReflex`（思考空窗期保命）兜底。
6. **三值逻辑与因果诚实**：保持 Kleene 三值（`true | false | undefined`），`unknown` 永不塌缩为 `false`；效果轴（`effectStatus`）与控制轴（`controlStatus`）正交；严格执行 `pass ⇒ changed`（已满足且世界无变化报 `no_op`）。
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
2. **完整 `BlockState` 属性暴露**：所有方块均附带精简后的 `props`（只序列化非空属性，如 `{ "facing": "north", "half": "top", "lit": "true", "age": "7", "level": "3", "waterlogged": "false" }`）。流体等级 `level` 是解决水流识别、定位水源的关键。流体格额外输出 `{ amount, falling, source }`：`amount` 取 `FluidState.getAmount()`（8=源或下落，7..1=流动），`BlockState.props.level` 是另一套刻度（0=源，1..7=流动，8..15=下落），两者必须同时给出，禁止只给其一。
3. **物品栈与实体元数据**：
* 物品：`{ slot, item, count, damage?, max_damage?, enchants?: Record<string, number>, custom_name?, potion? }`。
* 实体：`{ id, type, pos, vel, yaw, pitch, hp?, max_hp?, hostile, projectile, on_ground, item_drop?: { item, count }, extra?: { baby?, sheared?, profession? } }`。


4. **合法窗口观测（严守非作弊）**：服务端读取 `player.containerMenu`——仅返回玩家**当前已打开窗口**（`containerId == 0` 为玩家背包；`> 0` 为箱子/工作台/熔炉/附魔台/铁砧/村民交易），包含每个槽位的 `menu_slot`、`section`、`inv_index`、光标物品 `carried`，以及窗口可见属性（熔炉 `lit_time`, `lit_duration`, `cooking_progress`, `cooking_total_time`；附魔台 `costs[3], clues[3], levels[3]`；村民 `offers[]`）。未打开的方块容器**绝不提供读取接口**。熔炉那四个原始值在私有 `ContainerData` 里，公开的 `getBurnProgress()` / `getLitProgress()` / `isLit()` 给不出 tick，需一个 `@Accessor("data")` 的只读 mixin 读 `0..3`。
5. **全量块变更捕获与 Mixin 并发修复**：
* 删除 `BlockItemPlaceMixin` 中有重入隐患的实例字段 `mcagent$before`，改用 `ThreadLocal<ArrayDeque<BlockState>>` 栈记录玩家放置归因。
* 新增 `LevelChunkSetBlockMixin`（注入 `LevelChunk#setBlockState`）：凡距离任一在线玩家水平 ≤ 48 格的方块状态变化（含**仅属性变化**如熔炉 `lit: true -> false`、小麦 `age: 6 -> 7`、水流扩散、落沙、爆炸、活塞），全部写入 `EventLog` 并实时推送 SSE！归因表在同 tick 内优先匹配玩家破坏/放置事件以填充 `actor`，其余归为 `actor: "world"`。事件结构体新增 `dimension`（`level.dimension().location()`），同 tick 内同坐标的多次变更合并为一条（取最终 `after`），防止爆炸/水流冲爆 4096 环形缓冲。
6. **背包与窗口事件的产出**：服务端每 tick 对每个在线玩家的 `Inventory` 与 `player.containerMenu.slots` 做缓存快照对比，槽位或 `carried` 变化即产出 `inventory_changed` / `window_changed` 帧（含 `windowId`、`type`、变化的 `menuSlot` 与前后物品）。这是 `body.window.*` 的权威确认来源，不依赖 S2C 回包。



### 2.2 HTTP & SSE 端点契约（`127.0.0.1:8765`）

| 端点 | 方法 | 用途与返回要点 |
| --- | --- | --- |
| `/health` | `GET` | `{ ok, server_tick, mc, mod_version, event_epoch, event_seq }` |
| `/tags` | `GET` | 官方 `blocks` / `entities` / `items` 标签表（启动后不变，客户端缓存） |
| `/snapshot` | `POST` | 单 tick 原子局部快照。`want` 支持：`self`, `blocks`, `entities`, `inventory`, `window`；`include_props` 默认 `false`，决定 `blocks` 是否附带 `props`。`self` 增加 `vel`, `air`, `max_air`, `light`, `biome`, `attack_cooldown`, `window_id`, `window_type`, `effects[]`, `main_hand`, `off_hand` |
| `/events` | `GET` | 游标拉取 `?epoch=E&seq=S&max=N`（断线补齐用） |
| `/stream` | `GET` | **新增 SSE 长连接** (`text/event-stream`)：`self_tick` 每 tick（20Hz）推送，`block_changed` / `entity_delta` / `inventory_changed` / `window_changed` 有变更即推；每帧带 `dimension` 与 `(epoch, seq)`。独立写线程 + 每连接有界队列，慢连接丢帧并置 `reset_required`，不得占用 `HttpApi` 的请求线程池；支撑 TS 侧实时 `SurfaceShell` 与 `≤150ms`（3 tick）Guard 抢占 |
| `/raycast` | `POST` | **新增权威视线检测**：入参 `{ player, target_pos?, face?, max_distance? }`，在服务端线程调用 `level.clip(new ClipContext(from, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, player))`（1.20.1 没有 `clip(Block, Fluid)` 重载），返回精确 `{ hit_type, hit_pos?, hit_face?, hit_vec?, clear_to_target, distance }` |
| `/recipes` | `POST` | **新增权威配方查询**：入参 `{ item, include_smelting?: boolean }`，读取 `server.getRecipeManager()` 返回所有 2×2 / 3×3 合成配方（含精确槽位布局与 tag 展开）、熔炉/高炉/烟熏炉烧炼配方及标准燃料燃烧 tick 表 |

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
  props?: Record<string, string>;   // 可选状态属性，如 { facing: "north", half: "bottom" }
}

export interface ItemMeta {
  damage?: number;
  maxDamage?: number;
  enchants?: Record<string, number>;
  customName?: string;
  potion?: string;
}

export interface ItemStack {
  slot: number;                     // 背包逻辑格 0..40 或窗口 menuSlot（视上下文明确标注）
  item: string;
  count: number;
  meta?: ItemMeta;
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
  stack: Omit<ItemStack, 'slot'> | null;
}

export interface WindowState {
  windowId: number;            // 0 = 玩家背包
  type: string;                // "minecraft:inventory" | "minecraft:furnace" | "minecraft:crafting" | ...
  title?: string;
  carried: Omit<ItemStack, 'slot'> | null; // 当前光标拿着的物品
  slots: WindowSlot[];
  furnace?: { litTime: number; litDuration: number; cookProgress: number; cookTotal: number };
  enchant?: { options: Array<{ cost: number; clueEnchant?: string; clueLevel?: number }> };
  merchant?: { offers: Array<{ index: number; costA: Omit<ItemStack, 'slot'>; costB?: Omit<ItemStack, 'slot'>; result: Omit<ItemStack, 'slot'>; uses: number; maxUses: number }> };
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
  controllable: boolean;       // Mineflayer=true, ClientMod=false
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
    close(): Promise<Receipt>;
  };
  readonly session: {
    state(): Promise<BodyState>;
    join?(opts?: ConnectOptions): Promise<void>;
    leave?(): Promise<void>;
    respawn(): Promise<Receipt>;
    chat(message: string): Promise<Receipt>;
    command(cmd: string): Promise<Receipt>;
  };
}

```

### 3.4 统一回报包络：`WorldDelta`、`AmbientHud`、`ReportMode` 与 `ActionResult`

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
    pos: Vec3;
    biome: string;
    hp: number; maxHp: number;
    food: number; airPct: number;
    light: number; onGround: boolean;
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
    slotDiffs: Array<{ slot: number; before: ItemStack | null; after: ItemStack | null }>;
    netCounts: Record<string, number>;
  };
  window?: {
    windowId: number;
    type: string;
    slotDiffs: Array<{ menuSlot: number; before: Omit<ItemStack, 'slot'> | null; after: Omit<ItemStack, 'slot'> | null }>;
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
    hpDelta: number; foodDelta: number; airDelta: number;
    heldChanged?: { before: string | null; after: string | null };
  };
}

export interface ActionResult<T = unknown> {
  tool: string;
  effectStatus: EffectStatus;
  controlStatus: ControlStatus;
  controlOnly?: boolean;
  reason?: string;
  reasonDetail?: string;
  failedPhase?: string;
  reportMode: ReportMode;
  escalatedFrom?: 'compact';   // compact 模式遇错自动升级为 detail 时标出
  /** 判断依据：每条断言的来源与三态归因；与 effectStatus 正交，必须保留 */
  evidence?: Array<{ claim: string; source: Source; value?: unknown }>;
  attribution?: 'self_confirmed' | 'self_temporal' | 'foreign' | 'unattributed' | 'unknown';
  data?: T;
  trace?: StepTraceEntry[];    // detail 模式必带；compact 成功时省略，失败时强制展开
  delta?: WorldDelta;          // compact 模式可折叠 blocks.changes 与 inventory.slotDiffs，保留 netCounts
  hud: AmbientHud;             // 每次调用必带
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

export type SelfField =
  | 'pos' | 'feet_pos' | 'hp' | 'food' | 'air' | 'on_ground' | 'attack_cooldown'
  | 'window_id' | 'held_item' | 'held_durability_left'
  | 'tick' | 'yaw' | 'pitch' | 'facing';

export type QuerySpec =
  | { kind: 'self'; field: SelfField }
  | { kind: 'block'; pos: Expr }            // 返回 BlockSpec | unknown
  | { kind: 'match_block'; pos: Expr; expect: Expr } // 返回 Tri（支持 BlockSpec 部分属性匹配）
  | { kind: 'block_prop'; pos: Expr; prop: 'is_solid' | 'is_fluid' | 'is_air' | 'is_hazard' } // 官方碰撞箱 + HazardRegistry
  | { kind: 'crosshair'; maxDist?: Expr }   // 准星指向方块的 { pos, face, block }
  | { kind: 'inv_count'; item: Expr }       // 返回 number | unknown
  | { kind: 'inv_slot'; slot: Expr }        // 返回 ItemStack | null | unknown
  | { kind: 'window_slot'; menuSlot: Expr } // 返回 WindowSlot | unknown
  | { kind: 'cursor' }                      // 返回 { item, count } | null
  | { kind: 'find_slot'; scope: 'inv' | 'window_container' | 'window_player'; item?: Expr; empty?: boolean; exclude?: Expr }
  | { kind: 'object_cells'; handle: Expr; surfaceOnly?: boolean }
  | { kind: 'area_cells'; anchor: Expr; size: Expr; offset?: Expr }
  // filter 默认 radius 由调用方给出；inFovDeg 由服务端用玩家视角向量与实体坐标算夹角；sortBy: 'angle' 即"离准星夹角最小优先"
  | { kind: 'entities'; filter?: { type?: Expr; hostile?: Expr; radius?: Expr; inFovDeg?: Expr }; sortBy?: 'dist' | 'angle' }
  | { kind: 'nearest_hostile_dist' }
  | { kind: 'hazard_adjacent'; kindFilter?: 'any' | 'lava' | 'fire' | 'fluid' }
  | { kind: 'entity_alive'; entityId: Expr };

export interface GuardSpec {
  id: string;
  when: Expr;                               // 必须求值为 true 才安全；false 触发抢占；unknown 按 onUnknown 处理
  onUnknown?: 'ignore' | 'trip';            // 默认 'ignore'
  pollMs?: number;                          // 默认 150ms
}

export type Stmt =
  | { op: 'let'; name: string; value: Expr }
  | { op: 'call'; action: string; args?: Record<string, Expr>; save?: string; report?: ReportMode }
  | { op: 'seq'; steps: Stmt[] }
  | { op: 'for_each'; source: Expr; as: string; indexAs?: string; body: Stmt[]; onItemFail?: 'abort' | 'continue' | 'retry'; maxRetries?: number }
  | { op: 'loop'; maxIters: Expr; until?: Expr; body: Stmt[] }
  | { op: 'branch'; cond: Expr; then: Stmt[]; else?: Stmt[]; onUnknown?: 'abort' | 'else' | Stmt[] }
  | { op: 'assert'; predicate: Expr; message?: string; retries?: number; onFail?: 'abort' | 'recover'; recover?: Stmt[] }
  | { op: 'guard'; invariants: GuardSpec[]; body: Stmt[]; onTrip?: Stmt[] }
  | { op: 'try'; body: Stmt[]; catch?: Stmt[]; finally?: Stmt[] };

export interface FlowProgram {
  name?: string;
  description?: string;
  params?: Record<string, { type: string; description?: string; default?: unknown; required?: boolean }>;
  preconditions?: Expr[];
  steps: Stmt[];
  postconditions?: Expr[];
}

```

---

## 4. 双后端极薄驱动规范 (`BodyPort`) 与一致性锁

### 4.1 彻底删除的旧代码

* **ClientMod 删除**：`ProductionTasks.java`（650 行）、`ClientReads.java`（170 行）、`Digger.java` 中的 `breakThrough` 挖穿逻辑、`WalkTask.java` 中的 `allowModify` 与 `digger` 耦合、`Nav.java` 中的 `allowModify` 分支。
* **Mineflayer 删除**：`craft`、`smelt`、`enchant`、`anvilCombine`、`trade`、`digBlockingBody`、`digStaircase`、`raycast`、`lookupRecipe`、`worldInfo`、`containerContents`、`canReach`、`canSee`、`sleep(800)`。

### 4.2 `ClientModBodyAdapter` 通信协议升级（消除 HTTP 阻塞）

将 `ControlHttp.java` 替换为 `ControlSocketServer.java`（本地 `127.0.0.1:8766` TCP JSON-Lines 单连接，支持并发帧）：

* **上行帧（TS → Java）**：
* `{ "id": 12, "op": "body.motion.walk", "args": { "pos": [10,64,5], "range": 1 } }`
* `{ "id": 0, "op": "body.motion.stop" }` —— **带外最高优先级**，无需等待前一个任务完成，立刻投递 `mc.execute(() -> dispatcher.cancelActive())`，1 tick 内释放全部按键与挖掘进度。


* **下行帧（Java → TS）**：
* 进度心跳（可选）：`{ "id": 12, "event": "progress", "moved": 3 }`
* 终态回执：`{ "id": 12, "receipt": { "accepted": true, "code": "ok" } }`



Java 侧总代码量压减到 ~600 行，仅保留 5 个类：`ClientControllerMod`、`ControlSocketServer`、`ControlDispatcher`（单槽 + 立刻取消）、`ControlledInput`、`BodyOps`（纯步行 `PureNav` + `PureWalkTask` + 单块严格 LOS `SingleDigger` + 瞬时点击/交互）。

### 4.3 `MineflayerBodyAdapter` 精简魔改要点（~280 行）

1. **严格 LOS 禁穿墙 `body.hand.mine(pos, face)**`：
* 计算 `face` 中心点 `faceCenter`，先 `await bot.lookAt(faceCenter, true)` 并等 1 tick。
* 调用 `bot.world.raycast(eyePos, unitDir, 4.5)` 校验首个命中方块是否为 `pos`；若命中其他方块，**立刻返回 `{ accepted: false, code: 'blocked_by', blocker: { pos: hitPos, block: hitBlock.name } }**`。
* 仅挖掘 `pos` 单块，监听 `body.motion.stop()` 信号随时调用 `bot.stopDigging()`。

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
* 订阅 `WorldPort.stream()`（SSE 长连接，断线自动用 `(epoch, seq)` 重连补帧，若 `reset_required` 则触发全量重同步）。
* 广播事件：`self_tick`、`block_changed`、`inventory_changed`、`window_changed`、`entity_delta`、`stream_reset`。


2. **`WorldStore`**（唯一内存状态源，挂在 `ResidentRuntime` 实例上）：
* 持有：`self: Fact<SelfState>`、`inventory: Fact<ItemStack[]>`、`window: Fact<WindowState>`、`entities: Map<number, EntityFact>`、`tags: TagTable`、`shell: SurfaceShell`、`discoveries: DiscoveryGraph`。
* **`SurfaceShell` 真正投入使用**：维护以玩家为中心 `r=24`（水平）、`h=±16` 的暴露表面壳（`Map<string, ExposedCell>`，含 `BlockSpec` 与暴露面法向 `Face[]`）。由 `EventBus` 的 `block_changed` 就地更新 3×3×3 邻域，跨区块边界自动平移补前沿。`act.nav.goto`、`obs.look`、`GuardEngine` **全部直接读取内存中的 `SurfaceShell**`，不再重复发 HTTP 查询。


3. **`HazardRegistry`**（全系统唯一危险判定）：
* 基于服务端官方 Tag（`minecraft:fire`, `minecraft:campfires`, `minecraft:wither_immune` 排除等）+ 明确流体/伤害块集合（`lava`, `flowing_lava`, `magma_block`, `cactus`, `powder_snow`, `sweet_berry_bush`），统一提供 `isHazard(spec)`、`isFluid(spec)`、`fluidFlowDir(shell, pos)`（通过比较周围同流体 `BlockState.level` 梯度直接算出水流方向！）。


4. **`StateDiffEngine`**：
* 提供 `checkpoint(): StateCheckpoint`（捕获当前 `eventSeq`、背包快照、窗口快照、实体血量快照、自身状态、附近掉落物）。
* 动作结束调用 `diff(cp: StateCheckpoint): WorldDelta`，零重复代码产出唯一标准 `WorldDelta`。
* 现有 `packages/execution/src/contract/engine.ts:16-17` 的两个模块级 `let`（`changeCursor`、`changeBaselineReady`）必须迁入该实例，遵守 §1.1-7。


5. **`ObservationProjector`（观测中间抽象层）**：
* 负责将 `WorldStore` 的原始表面壳投影为三档 LOD 视图 + 伴随式 HUD：
* **`buildHud(alerts): AmbientHud`**：每次工具返回强制附带，严格控制在 `maxChars` 默认 600 字符内（`threats` 仅限 12 格内敌对/投射物/紧邻危险块，`dropsNear` 仅限 8 格内），超出按该优先级裁剪并标 `omitted`。
* **`projectLook(params: LookParams)`**：
* `detail = 'brief'`（默认 `radius = 32`）：按 8 罗盘扇区 + `up/down` 聚合地貌高度差、主地表方块、流体/洞口、重要资源（矿/树/功能块/生物）计数，`maxChars` 默认 1200。
* `detail = 'standard'`（**默认档位**，默认 `radius = 20`）：
* **背景显著性折叠**：将出现频次最高且非任务焦点的普通地形块（如 `stone`, `dirt`, `grass_block`, `deepslate`, `netherrack`）折叠为 1 行 `backgroundSummary`，绝不逐块输出。
* **语义对象聚合**：对其余暴露块做连通分量聚合（按 `focus` 权重排序，如 `mining` 优先 `#ores`+岩浆+洞穴，`farming` 优先耕地/作物/水源，`building` 优先人造块/容器，`combat` 优先实体/掩体）。
* 每个对象附带便宜 Affordance：`{ handle, label, anchor, size, dir, edgeDist, bbox, touchable, losHint, needTool, haveTool, stateSummary?, hazardsAdjacent? }`，其中 `anchor` 是该对象最近的暴露格、`bbox` 是精确包围盒，二者直接可作几何施工的锚点。
* 受 `maxChars`（默认 3200）硬预算控制，超出自动截断低显著性尾部并标 `omittedCount`。


* `detail = 'voxel'`（默认 `radius = 5, height = 3`）：裁剪 3D 字符层切片（`.` 空气、`#` 埋藏实心、`@` 自己、字母按 `legend` 映射、水/岩浆标出流向或 `level`），另附一张**稀疏 `stateOverrides` 表**（只列具有非默认属性的关键格，如楼梯朝向、半砖上下、门开关、作物 `age`）。


* **`projectInventory(detail: 'summary' | 'slots')`**：默认 `summary`（物品总数 + 快捷栏 0–8 + 装备 + 带耐久/附魔工具）；`slots` 返回完整 0..40 精确映射。



### 5.2 精确锚点坐标的获取

执行层与组合层必须分开看：

* **L0/L1 执行层**：**必须**是精确整数坐标 `[x, y, z]`，Minecraft 是离散体素世界，挖掘/放置落点不能模糊。
* **LLM / L3 组合层**：**绝不需要也不应该让 LLM 手算几十个方块的绝对坐标**。LLM 只需要提供 **"1 个锚点坐标 `origin` + 1 个朝向 `facing`"**，图形本身全部用相对坐标 `(u, v)` 或 `(fwd, right, up)` 表达，运行时由 Flow IR 自动投影成精确绝对坐标。

那这"1 个锚点"的准确坐标怎么获取？四条无作弊路径，全部严格基于表面可见，零透视：

1. **`obs.raycast()`**：直接返回准星正对着的那个方块的精确 `{ pos: [x,y,z], face, block }`。这是对应"对着前面那面墙"最自然的方式——准星指着哪，锚点就在哪。IR 内等价形式为 `{ kind: 'crosshair' }`。
2. **`obs.look(detail="standard")`**：每个聚合对象的 `anchor`（最近暴露格）与 `bbox: [min, max]` 本身就是精确坐标（如一堵墙的 `bbox.min` 直接当左下角锚点）。
3. **`obs.look(detail="voxel")`**：带 `origin` 与逐层字符格，任意格坐标即 `origin + [dx, dy, dz]`。
4. **相对自身派生**：用 `{ query: { kind: 'self', field: 'feet_pos' } }` + `basis(self.facing)` 推出"我正前方 2 格的地面"作为锚点，连 `obs.look` 都不用多调一次。

`basis(facing)` 的冻结表（`+X` 东、`+Y` 上、`+Z` 南，`right = fwd × up`，`up = (0,1,0)` 恒定）：

| facing | yaw | fwd | right |
| --- | --- | --- | --- |
| `north` | 180 | `(0,0,-1)` | `(1,0,0)` |
| `east` | 270 | `(1,0,0)` | `(0,0,1)` |
| `south` | 0 | `(0,0,1)` | `(-1,0,0)` |
| `west` | 90 | `(-1,0,0)` | `(0,0,-1)` |

四个对角方向取相邻两轴的归一化和，`right` 按同一叉乘推导。

---

## 6. L1 执行内核 (`@mc-agent/kernel`)

### 6.1 核心运行时组件（类设计）

1. **`BodyLease`（可抢占独占身体锁）**：
```ts
export class BodyLease {
  private current: { id: string; priority: number; controller: AbortController; done: Promise<void> } | null = null;
  /**
   * 获取身体控制权。高优先级(P0 Reflex > P1 Action)可立即抢占低优先级。
   * 抢占时先触发 current.controller.abort(reason)，并调用 body.motion.stop() 等待其干净退出。
   */
  async acquire<T>(
    priority: 0 | 1,
    label: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

```


2. **`GuardEngine`（嵌套作用域 + 实时抢占）**：
* 维护一个 `GuardScope[]` 栈：栈底为**内核级安全底线**（可通过配置调整阈值，如 `hp <= 4`、`in_lava`、`air <= 20%`），栈上是 `Flow IR` 的 `guard` 语句动态压入的局部不变量。
* 订阅 `EventBus`（每收到 `self_tick` / `block_changed` / `entity_delta` 或每 150ms 节流求值）。
* **修复旧版致命 bug**：一旦任一活跃 `GuardSpec` 求值为 `false`，**立刻触发当前活跃任务的 `AbortController.abort({ kind: 'guard_tripped', guardId, scopeId })` 并直接向 `BodyPort` 发 `body.motion.stop()`**，不等动作自然返回！


3. **`IdleReflex`（不时停思考空窗期守卫）**：
* 当 `BodyLease` 空闲（LLM 正在思考）时自动激活。
* 监听 `EventBus`：若突发致命威胁（掉进岩浆/着火、苦力怕进入 4.5 格、受到伤害且有近身敌对），以 `P0` 优先级立刻执行确定性微反射（如：往安全方向 `body.motion.steer` 撤出 2–3 格、若副手/快捷栏有盾则 `body.hand.hold('off')` 举盾、或往脚下倒水桶），并将 `reflexEpoch++` 及动作记录写入 `alerts`。
* **陈旧意图拦截**：每个从 MCP 进来的非防御类动作，若检测到 `IdleReflex` 在上一次工具返回后触发过位移/掉血，直接以 `controlStatus: 'blocked', reason: 'world_changed_during_think'` 拦截并返回最新 `hud` 和 `alerts`，避免 LLM 基于旧世界快照执行自杀指令。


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
   * 连续 (curTick - lastProgressTick) > stallTicks -> controller.abort('stall')
   * 总耗时 > maxTicks -> controller.abort('max_ticks_exceeded')
   */
  attach(controller: AbortController): () => void;
}

```


5. **`WatcherManager`（后台异步世界监视器）**：
* 管理 `watch.add(id, spec, policy)` 注册的持久监视器，支持：
* `predicate` 监视（如 `block(furnacePos).props.lit == "false"`、`block(cropPos).props.age == "7"`、`self.time_of_day == "day"`）；
* `timer` 监视（精确按 `serverTick >= targetTick` 触发，如烧 4 个铁 = `startTick + 800`）；
* `any_of` 组合监视（如 `timer(800) OR furnace.lit == false`，谁先到触发谁并自动撤除该一次性 Watcher！）。


* `policy: 'notify'` 写入 `alerts` 邮箱随下次工具返回带给 LLM；`policy: 'preempt'` 额外触发 `AbortController` 立即打断当前动作并将控制权交还 LLM。



### 6.2 L1 原子动作全表（命名空间 `obs.* / body.motion.* / body.hand.* / body.window.* / body.session.* / watch.*`）

| 动作名 | 核心参数 | 语义与断言规则 |
| --- | --- | --- |
| `obs.look` | `{ detail?: 'brief'|'standard'|'voxel', radius?, height?, focus?, filter?, maxTokens? }` | 默认 `detail='standard'`；不占身体锁 |
| `obs.inventory` | `{ detail?: 'summary'|'slots' }` | 默认 `detail='summary'` |
| `obs.inspect` | `{ target: Target | 'open_window' }` | 查看单目标全量状态/6面LOS/当前打开窗口所有槽位与属性 |
| `obs.raycast` | `{ maxDistance?: number }` | 准星所指方块的精确 `{ pos, face, block }` 与实体；几何施工的唯一"我指着哪"入口 |
| `obs.recipes` | `{ item, includeSmelting?: boolean }` | 返回权威配方并自动对照背包计算 `missing` |
| `obs.memory` | `{ query?, kind?, radius?, includeStale? }` | 读取 `DiscoveryGraph`（明确标 `source: 'memory'`） |
| `body.motion.aim` | `{ target: Vec3 | { yaw, pitch } | Target }` | `controlOnly: true` |
| `body.motion.steer` | `{ controls: ControlFlags, ticks?: number, until?: Expr }` | 底层 20Hz 输入驱动；`until` 由内核监听 `EventBus` 命中即 `stop()`；跑酷/搭桥基石 |
| `body.motion.walk` | `{ target: Target, range?: number }` | 纯步行（调 `BodyPort.motion.walk`，严禁改地形）+ `ProgressWatchdog` |
| `body.motion.track` | `{ entityId: number, ticks?: number, until?: Expr }` | 20Hz 闭环锁头跟踪实体；受 `GuardEngine` 与 `AbortSignal` 实时抢占 |
| `body.motion.stop` | `{}` | 立即调用 `BodyPort.motion.stop()` |
| `body.hand.select` | `{ slot: 0..8 }` | 切换快捷栏 |
| `body.hand.mine` | `{ pos: Vec3, face?: Face }` | 内核先调服务端 `/raycast` 确认合法 LOS 与最佳暴露面，再调 `BodyPort.hand.mine`；**禁穿墙、禁自动挖挡路块**；权威校验 `block@pos == air` |
| `body.hand.use_block` | `{ pos: Vec3, face?: Face, hitUv?: [number, number], hand?: Hand, sneak?: boolean }` | 精细右键方块（半砖上下、楼梯朝向、潜行贴箱放块、开窗、去皮、锄地、骨粉、倒水） |
| `body.hand.use_entity` | `{ entityId: number, hand?: Hand, sneak?: boolean }` | 右键实体（喂食、剪毛、挤奶、骑乘、开交易） |
| `body.hand.attack` | `{ entityId: number }` | 单次挥击（先 `aim` 到实体中心） |
| `body.hand.hold` | `{ hand?: Hand, ticks?: number, until?: Expr }` | 按住使用（吃/喝/拉弓/举盾），`until` 满足或 `ticks` 到即松手 |
| `body.window.click` | `{ menuSlot: number, mode: ClickMode, hotbar?: number }` | 原版协议单次槽位点击（7 种原生模式）；普通槽位等 1 tick，结果槽等更新或超时；权威校验读服务端窗口事件 |
| `body.window.button` | `{ buttonId: number }` | 点击窗口按钮（附魔/切石/织布） |
| `body.window.rename` | `{ text: string }` | 铁砧重命名 |
| `body.window.trade` | `{ index: number }` | 选择村民交易项 |
| `body.window.close` | `{}` | 若光标非空先自动归回玩家空位，再关窗 |
| `watch.add` | `{ id: string, spec: WatchSpec, policy?: 'notify'|'preempt', once?: boolean }` | 注册后台异步监视器 |
| `watch.remove` / `watch.list` | `{ id? }` | 管理监视器 |
| `watch.await` | `{ ids?: string[], until?: Expr, maxTicks: number, guards?: GuardSpec[] }` | 受安全监视保护的主动等待 |
| `body.session.chat` / `body.session.command` / `body.session.respawn` / `body.session.join` / `body.session.leave` | 同原生命周期 | 连接与元操作 |

---

## 7. L2 白盒直觉标准库 (`@mc-agent/stdlib`)

### 7.1 核心框架：`GlassBoxRunner` 与 `ReportFormatter`

所有 L2 动作都用纯 TypeScript 编写，**只能调用 L1 动作与 `WorldStore**`（绝不直接碰 `BodyPort`）。统一通过 `GlassBoxRunner` 执行：

```ts
// packages/stdlib/src/runner.ts
export interface L2Context {
  kernel: Kernel;
  store: WorldStore;
  signal: AbortSignal;
  /** 记录一个带计时的透明阶段；子步骤失败自动标出 failedPhase */
  phase<T>(name: string, fn: () => Promise<{ ok: boolean; value?: T; detail?: string; effectStatus?: EffectStatus; controlStatus?: ControlStatus }>): Promise<T>;
}

export function formatReport<T>(raw: RawExecutionResult<T>, requestedMode: ReportMode = 'detail'): ActionResult<T> {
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

1. **`act.nav.goto`** `{ target, range = 1.5, allowMine = false, allowBridge = false, maxSteps = 64, report = 'detail' }`
* **Phase 1 (`pure_walk`)**：优先尝试 `body.motion.walk(pos, range)`（零破坏）。成功直接返回。
* **Phase 2 (`terrain_nav`，仅当 `allowMine || allowBridge` 且纯步行失败)**：在 TS 层基于内存中的 `SurfaceShell` 跑有界 3D A*（上限 4000 节点，避开 `HazardRegistry` 危险块与流体；单次下落 ≤ 1 格若 `allowMine`，上台阶 ≤ 1 格）。算出宏观路径后逐段执行：可走段调 `body.motion.walk`，挡路实心块先换最佳工具调 `body.hand.mine`（带相邻流体安全检查，防挖穿水/岩浆），脚下缺支撑且 `allowBridge=true` 则选垃圾块调 `body.hand.use_block` 垫脚。
* **极端地形边界（Fail-Fast）**：若规划阶段被流体（如逆向水流）、悬崖或预算耗尽阻断，**绝不空转**，立刻返回 `controlStatus: 'blocked'` + `blocker: { pos, block, fluidFlowDir? }`，交还 LLM 用 `obs.look(detail='voxel')` + `body.motion.steer` 或填水策略处理。

2. **`act.inv.equip`** `{ item: string | TagSelector, dest?: 'hand' | 'offhand' | 'head' | 'chest' | 'legs' | 'feet', bestForBlock?: string, report = 'detail' }`
* 读 `WorldStore.inventory`（支持选最佳挖掘工具，自动跳过耐久为 1 的工具若可选）。
* 若在快捷栏 `0..8` 且 `dest === 'hand'`，直接 `body.hand.select(slot)`（0 延迟）；否则通过 `body.window.click(..., 'swap_hotbar')` / `'shift_left'` 完成。`dest === 'offhand'` 在窗口 0 用标准三步左键：拿起源格 → 点 `menuSlot=45` → 若光标仍有换下的旧物就点回源格。权威断言 `obs.self.held`。

3. **`act.inv.distribute`** `{ item: string, layout: Array<{ slot: number; count: number }>, clearOthers?: boolean, report = 'detail' }`
* **精准解决 36 格任意指定组合分配**。
* 参数 `slot` 为玩家逻辑格 `0..35`（内部确定性映射为窗口 0 的 `menuSlot`：`slot < 9 ? 36 + slot : slot`）。
* 阶段：校验总数充足 → 确保 `windowId === 0`（若开着别的窗口先 `body.window.close`）→ 在 `try/finally` 内：先处理当前已超过目标数的格（拿起多余），再遍历欠缺格（`body.window.click('left')` 整组放入、`body.window.click('right')` 每次 1 件；不提供 drag，见 §3.3）→ `finally` 保证光标剩余物品安全放回空位 → 逐格权威断言所有目标格 `{ item, count }` 精确匹配。
* 点击预算：以 Phase 3 验收的 64 块石头为例，最坏 1 次拿起 + 64 次右键 = 65 次点击；普通槽位不等回包、按 1 tick 节流，约 3 秒。一般情形随目标件数线性增长。

4. **`act.block.mine`** `{ target, autoApproach = true, allowModifyApproach = false, breakThrough = false, equipBest = true, report = 'detail' }`
* 解析目标并权威确认非空气 → 若距离 > 4.5 且 `autoApproach` 则调 `act.nav.goto(range: 3.5)` → `act.inv.equip({ bestForBlock })` → 调服务端 `/raycast` 检查 LOS：
* 直接可见 → `body.hand.mine(pos, bestFace)`。
* 被遮挡且 `breakThrough = true` → 先循环挖掉挡路块（最多 4 块且拒绝挖危险/流体相邻块），再挖目标。
* 被遮挡且 `breakThrough = false` → 立刻返回 `blocked_by`。


* 权威验证 `block@pos == air`，结果中显式附带附近新生成的掉落物列表。


5. **`act.block.place`** `{ pos: Vec3, block: BlockSpec, autoApproach = true, replaceExisting = false, report = 'detail' }`
* 若当前已匹配 `BlockSpec` 直接报 `no_op`。
* 若目标非空气且 `replaceExisting = true` 先调 `act.block.mine`；否则报 `blocked_by`。
* 自动检测玩家自身碰撞箱是否占据目标格（若是则先 `act.nav.goto` / `body.motion.steer` 退开 1 格！避免"站在目标格里放不下去"的经典坑）。
* 计算合法参考邻块、放置面 `face`、`hitUv`（根据 `block.props.half` 自动算 `0.2` 下半砖 / `0.8` 上半砖；根据 `block.props.facing` 自动调整站位或朝向）、`sneak`（若参考块是箱子/熔炉/工作台自动 `sneak: true` 防止误开界面）。
* `act.inv.equip` → `body.hand.use_block` → 权威断言 `match_block(pos, block)`。

6. **`act.work.craft`** `{ item: string, count = 1, table?: Target, autoPlaceTable = false, report = 'detail' }`
* 阶段 1 (`plan_recipe`)：调服务端 `/recipes`，选出当前背包材料最充裕的配方，计算精确迭代次数 `times = ceil(count / yield)` 与是否需要 3×3。
* 阶段 2 (`acquire_table`)：若需 3×3，优先找 `table` 参数或 6 格内可见 `crafting_table` 并 `act.nav.goto(range: 3.5)`；若无且 `autoPlaceTable = true` 且背包有工作台，自动在身旁空地调 `act.block.place`。
* 阶段 3 (`open_and_craft`)：若用工作台则 `body.hand.use_block` 开窗并等 `windowId > 0`。在 `try/finally` 内：逐次用 `body.window.click` 精确摆料（**不调 Mineflayer `bot.craft**`，完全由 TS 按槽位协议点击并等服务端槽位确认，支持大批量一次放多组再 `shift_left` 取输出槽 0！）→ `finally` 归位光标并 `body.window.close`。
* 阶段 4 (`verify`)：权威背包增量校验，部分合成报 `ambiguous` 绝不报 `pass`。

7. **`act.work.smelt_load` & `act.work.smelt_take`**（**彻底异步化，绝不阻塞死等**）
* **`act.work.smelt_load`** `{ target: Target, input?: { item, count }, fuel?: { item, count }, watchId?: string, report = 'detail' }`：
* `act.nav.goto(range: 3.5)` → `body.hand.use_block` 开炉 → 读权威 `obs.inspect('open_window')` **看清炉内现状**（已有原料/燃料/成品及 `litTime`）。
* **智能处理存量与冲突**：若炉内已有不同原料且未空，拒绝盲放并返回现状；若已有同种原料，只补缺口（或按显式 `mode: 'add' | 'ensure_at_least'`）。
* 用 `body.window.click` 放入精确数量的 `input`（`section='input'`）与 `fuel`（`section='fuel'`）→ `try/finally` 关窗。
* 若传入 `watchId`（或默认自动生成）：按当前炉内待烧数量 `N` 计算理论完成 tick（`now + N * 200`），通过 `watch.add` 注册**复合异步监视器**：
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

* **静态校验（零执行）**：在 `flow.validate` 与 `flow.define` 时检查：所有 `action` 是否存在于 L1/L2/已激活 L3、所有 `loop` 是否声明 `maxIters`、变量引用作用域合法性、禁止无界递归（最大嵌套深度 8）。
* **变量与三值求值**：`ExprEvaluator(expr, vars, store)` 全面支持 `$var.nested.field` 动态绑定到世界查询参数中（修复旧版 `evalPredicate` 无法读取循环变量 `vars` 的硬伤）。
* **抢占与清理保证**：
* `guard` 语句进入时向 `GuardEngine.pushScope(invariants)` 压栈，`finally` 中出栈；若运行中被该 scope 触发抢占，捕获 `GuardTrippedError`，自动切换到一个独立短预算上下文执行可选的 `onTrip` 应急步骤（如后退/倒水），然后返回 `controlStatus: 'interrupted'` 及已完成的子步统计。
* `try / finally` 中的 `finally` 块即使在被抢占或失败后也以最小安全预算执行（例如归位光标、关闭容器窗口）。


* **Report 折叠**：`flow.run` 同样接受 `report?: 'detail' | 'compact'`。`compact` 模式下，大循环（如放 64 个方块）成功的迭代折叠为统计摘要，失败的那一次迭代自动展开完整 `detail` 轨迹。

### 8.2 预置模范 L3 动作库（声明式 JSON/YAML，同时作为项目内置标准范例）

以下全部以 `FlowProgram` 声明式资产存放在 `packages/flow/stdlib-flows/` 中，覆盖要求的所有玩家高阶领域。内置模范库固定占 `lib.std.*`，Agent 自建动作只能落 `lib.agent.*`：

1. **`lib.std.blueprint3d`**（接收 `origin` + 三维数组 `grid[y][z][x]`，按 `y` 升序逐格目标条件化放置 + 逐格权威 `assert` + 全程 `guard` 监视血量/敌对/岩浆/建材充足）：
```yaml
name: lib.std.blueprint3d
params:
  origin: { type: object, required: true }
  grid: { type: array, required: true }      # BlockSpec[][][] (null 跳过)
  extraGuards: { type: array, default: [] }
steps:
  - op: let
    name: cells
    value: { op: grid3d_expand, origin: { var: origin }, grid: { var: grid }, order: y_asc_nearest, skipNull: true }
  - op: guard
    invariants:
      - { id: hp_safe, when: { op: '>=', args: [{ query: { kind: self, field: hp } }, 8] } }
      - { id: no_hostile, when: { op: '>', args: [{ query: { kind: nearest_hostile_dist } }, 6] } }
      - { id: no_lava, when: { op: '==', args: [{ query: { kind: hazard_adjacent, kindFilter: lava } }, false] } }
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
                args: { pos: { var: cell.pos }, block: { var: cell.spec }, autoApproach: true, replaceExisting: true }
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
  facing:   { type: string }          # 挖掘方向，如 "east"
  targetY:  { type: number }          # 目标高度，如 -58
  maxSteps: { type: number, default: 128 }
  floorBlock: { type: string, default: "minecraft:cobblestone" }
steps:
  - op: let
    name: b
    value: { op: basis, args: [{ var: facing }] }
  - op: let
    name: cur
    value: { query: { kind: self, field: feet_pos } }
  - op: guard
    invariants:
      - { id: hp_safe,      when: { op: '>=', args: [{ query: { kind: self, field: hp } }, 10] } }
      - { id: no_hostile,   when: { op: '>',  args: [{ query: { kind: nearest_hostile_dist } }, 6] } }
      - { id: no_lava_near, when: { op: '==', args: [{ query: { kind: hazard_adjacent, kindFilter: lava } }, false] } }
    body:
      - op: loop
        maxIters: { var: maxSteps }
        until: { op: '<=', args: [{ op: at, args: [{ query: { kind: self, field: feet_pos } }, 1] }, { var: targetY }] }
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
                args: { pos: { var: floorPos }, block: { id: { var: floorBlock } }, autoApproach: false }
                report: compact
          # 3. 稳步走下这一级，并更新 cur
          - op: call
            action: body.motion.walk
            args: { target: { kind: cell, pos: { var: nextFeet } }, range: 0.45 }
            report: compact
          - op: let
            name: cur
            value: { var: nextFeet }

```

**2D 图形破坏**支持两种范式：解析式图形（棋盘、矩形边框、圆形 `du*du + dv*dv <= r*r`、斜线）用 `range` + `filter` + `sort_by` 直接算出来，顺序（从上到下、从左到右、由中心向外螺旋）由 `sort_by` 一行决定；模板式图形（任意不规则 2D 像素图）传 `string[][]`（如 `"#.#.#."`）或编号顺序矩阵 `number[][]`（`0` 忽略，`1, 2, 3...` 按数字顺序破坏），由 `grid2d_expand` 按编号排序后直接送给 `for_each`。网格状隔一破一的竖墙即：

```yaml
name: lib.agent.checkerboard_wall
params:
  origin: { type: object }   # 墙面左下角精确坐标 Vec3（获取方式见 5.2）
  facing: { type: string }   # 玩家面向的罗盘方向，如 "north"
  width:  { type: number, default: 6 }
  height: { type: number, default: 6 }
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

* **`ActionLibrary`**：管理 Agent 自主定义/迭代的 L3 动作。强状态机 `draft -> active -> superseded / broken / retired`，纯在线门禁（`minUses`, `minPassRate`, `recentWindow`, `regressions <= repairs`），连续 2 次失败或回归自动置 `rollbackRequired`。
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
| `lib.*` / `skill.*` | `lib.std.blueprint3d`、`lib.std.mine_cluster`、`lib.std.staircase_down`、`lib.std.farm_cycle`、`lib.std.wood_strip`、`lib.std.smelt_pipeline`、`lib.std.parkour_jump`、`lib.std.combat_melee`、`lib.agent.<name>`、`skill.write` / `skill.list` / `skill.read` | 已激活 L3 动作与文本技能 |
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
* 实现 `@mc-agent/schema` 与 `@mc-agent/foundation`，含补齐后的 `Expr` 算子（`%`、`basis`、`vec_scale`、`grid2d_expand`）与 `QuerySpec` 查询（`crosshair`、`entities`、`block_prop` 及扩充的 `self` 字段）。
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
