# mc-agent v2 架构与详细实现规范

> 状态：现行规范（已覆盖 v2 分层重构、安全模型、权威能力、固定 15 工具 MCP 面及 Phase 5 开放世界升级；对应离线单测与双端 245 项实机夹具已落地）。

---

## 1. 设计不变量、分层总览与依赖图

### 1.1 硬不变量

1. **观测收敛与非作弊**：服务端只读 Mod (`mods/mcagent/src/main`) 是**唯一权威观测源**。严禁透视未暴露方块（仅扫描与空气/流体相邻的表面壳）；严禁偷看未打开容器的内部槽位（窗口状态仅在玩家实际打开该容器时可读）；服务端 Mod 绝不修改世界。
2. **客户端驱动零探针**：彻底删除客户端所有只读方法（`ClientReads.java` 与 Mineflayer 读方法），`raycast`、`recipes`、`window`、`worldInfo` 全部由服务端只读 Mod 权威提供。
3. **双后端零业务漂移**：同时保留 `mineflayer`（无头评测主力）与 `client-mod`（真实客户端/未来视觉接缝），但二者均退化为实现同一套 `BodyPort` 的哑驱动，严禁在驱动层写合成/熔炼/挖穿/安全策略。
4. **全系统唯一 IR**：只有 L3 编排层存在声明式 `Flow IR`；L0 是薄接口 `BodyPort`，L1/L2 是普通 TypeScript 实现（全仓只写一份）。
5. **不时停实机语义**：LLM 思考期间世界继续运行；由常驻进程内的事件订阅、安全规则引擎与受控空窗反射兜底。安全事件不能在动作边界被吞掉，也不能靠每 20 tick 轮询重新制造。
6. **三值逻辑与因果诚实**：保持 Kleene 三值（`true | false | undefined`），`unknown` 永不塌缩为 `false`；效果轴（`effectStatus`）与控制轴（`controlStatus`）正交；严格执行 `pass ⇒ changed`（已满足且世界无变化报 `no_op`）。
7. **零模块级全局可变状态**：所有游标、句柄缓存、Watcher、Guard 栈、规则锁存与已见观测版本全部挂在 `ResidentRuntime` 实例上，天然支持多实例与测试隔离。
8. **共享规则底座，三种语义**：Session 规则、Scoped guard 与普通 watch 共用同一份事件订阅、Expr 求值与注册生命周期底座，但语义独立：Session 规则 `true` = 危险触发，Scoped guard `true` = 安全，普通 watch `true` = 通知/抢占条件。不得把三者压成同一个布尔极性。
9. **安全策略不按动作名分类**：不允许用动作名白名单、`defense`/`offense` 名单或“不可放宽的动作集合”替代规则求值。默认生存规则可由配置按稳定 ID 关闭；关闭一条策略只删除该策略，不影响用户急停、停机 barrier、观测新鲜度、取消回执、窗口身份、LOS/碰撞校验与观测非作弊。
10. **权威能力单一来源**：方块掉落资格与基础挖掘速度只从服务端主线程对已观测目标/玩家实际槽位的 `/tool_eval` 读取；放置形态、点击面和站位由 `/place_eval` 在服务端按原版放置上下文求值。背包事实仍统一由 `WorldStore.inventory` 维护。缺失或失鲜返回 Unknown，不得按材质名、方块朝向表或测试回退猜测。
11. **固定 MCP 面**：对外只暴露 15 个固定工具名；内部点号名与七根职责仍保留，但不逐个暴露 `lib.*`，也不在版本生命周期变化时增删工具或发工具变更通知。桥只做路由翻译，不复制业务校验或动作实现。

### 1.2 分层与依赖方向（强制单向）

```text
                       ┌─────────────────────────────────────────────┐
                       │                 LLM (MCP)                   │
                       │  日常主力: obs__look / obs__query + L2 路由  │
                       │  复杂组合: flow__run (L3) | 微操: body__*    │
                       └──────────────────────┬──────────────────────┘
                                              │ stdio (MCP Bridge, 固定 15 路由)
┌─────────────────────────────────────────────┴─────────────────────────────────────────────┐
│                                  apps/agent (ResidentRuntime)                             │
│                                                                                           │
│  @mc-agent/interfaces-mcp  固定 15 路由；共享操作契约，无动态工具面变更                  │
│       │                                                                                   │
│       ├──▶ @mc-agent/flow       L3 声明式 Flow IR 解释器、静态校验器、L3 模范蓝图库       │
│       ├──▶ @mc-agent/knowledge  ActionLibrary (版本/在线门禁/回退) + SkillLibrary (文本)  │
│       ├──▶ @mc-agent/stdlib     L2 白盒直觉标准库 (act.work.*/act.inv.*/act.nav.* ...)    │
│       │          │                                                                        │
│       └──────────▼──────────────────────────────────────────────────────────────────────┐ │
│             @mc-agent/kernel    L1 执行内核: BodyLease + RuleRuntime/SessionRuleEngine  │ │
│                                 + GuardEngine + IdleReflex + ProgressWatchdog + Watcher │ │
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
│   ├── kernel/                                  # BodyLease / RuleRuntime / Session / Guard / Reflex / L1
│   ├── stdlib/                                  # L2 白盒标准库 + GlassBoxRunner + ReportFormatter
│   ├── flow/                                    # L3 Flow IR 解释器、校验器、内置模范蓝图
│   ├── knowledge/                               # ActionLibrary + SkillLibrary
│   ├── interfaces/mcp/                          # MCP 固定 15 路由与工具面适配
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
2. **完整 `BlockState` 属性暴露**：所有方块均附带精简后的 `props`（只序列化非空属性，如 `{ "facing": "north", "half": "top", "lit": "true", "age": "7", "level": "3", "waterlogged": "false" }`）。流体格额外输出权威 `fluid: { kind: 'water'|'lava'|'other', amount: 1..8, falling: boolean, source: boolean }`（取自 Mojang `FluidState`：8=源或下落，7..1=流动）。`props.level` 仍作为方块状态的一部分出现，但**流向判定只允许用 `fluid.amount` 梯度**，禁止混用两套刻度。fluid.kind 由服务端 FluidState 对官方水/岩浆标签的匹配给出，其他流体为 other；涉水权限不能按方块 ID 子串猜测。
3. **物品栈与实体元数据**：
* 物品：`{ slot, item, count, damage?, max_damage?, max_stack?, enchants?: Record<string, number>, custom_name?, potion? }`。
* 实体：`{ id, type, pos, vel, yaw, pitch, hp?, max_hp?, hostile, projectile, on_ground, item_drop?: { item, count }, extra?: { baby?, sheared?, profession? } }`。


4. **合法窗口观测（严守非作弊）**：服务端读取 `player.containerMenu`——仅返回玩家**当前已打开窗口**（`containerId == 0` 为玩家背包；`> 0` 为箱子/工作台/熔炉/附魔台/铁砧/村民交易），包含每个槽位的 `menu_slot`、`section`、`inv_index`、光标物品 `carried`，以及窗口可见属性（熔炉 `lit_time`, `lit_duration`, `cooking_progress`, `cooking_total_time`；附魔台 `costs[3], clues[3], levels[3]`；村民 `offers[]`）。未打开的方块容器**绝不提供读取接口**。熔炉那四个原始值在私有 `ContainerData` 里，公开的 `getBurnProgress()` / `getLitProgress()` / `isLit()` 给不出 tick，需一个 `@Accessor("data")` 的只读 mixin 读 `0..3`。
5. **全量块变更捕获与 Mixin 并发修复**：
* 删除 `BlockItemPlaceMixin` 中有重入隐患的实例字段 `mcagent$before`，改用 `ThreadLocal<ArrayDeque<BlockState>>` 栈记录玩家放置归因。
* `LevelChunkSetBlockMixin` 先捕获在线玩家附近的方块变化（含属性变化），再按与快照共用的玩家连通域判定可观察者。实时事件和回放仅向对应玩家返回，封闭空洞的变化不广播坐标或规格。可观察变化由壳维护合并补采。归因表在同 tick 优先匹配玩家破坏或放置事件，其余为 `actor: "world"`。事件带 `dimension`，同 tick、同维度、同坐标只保留首次 `before` 与最终 `after`；两者相同则丢弃。
6. **背包与窗口事件的产出**：服务端每 tick 对每个在线玩家的 `Inventory` 与 `player.containerMenu.slots` 做缓存快照对比，槽位或 `carried` 变化即产出 `inventory_changed` / `window_changed` 帧（含 `windowId`、`type`、变化的 `menuSlot` 与前后物品）。这是 `body.window.*` 的权威确认来源，不依赖 S2C 回包。
7. **权威方块/工具能力**：`/tool_eval` 在服务端主线程对已加载、可观测且与请求期望状态一致的一批坐标，评估玩家实际背包候选及空手。返回基础破坏速度与掉落资格，绑定服务端 epoch、当前状态和同次读取的库存。不得加载区块、泄露埋藏块或自动选择工具；完整接口和有效性条件见 §3.7。



### 2.2 HTTP & SSE 端点契约（`127.0.0.1:8765`）

| 端点 | 方法 | 用途与返回要点 |
| --- | --- | --- |
| `/health` | `GET` | `{ ok, server_tick, mc, mod_version, event_epoch, event_seq }` |
| `/tags` | `GET` | 官方 `blocks` / `entities` / `items` 标签表（启动后不变，客户端缓存） |
| `/snapshot` | `POST` | 单 tick 原子局部快照。`dimension?` 缺省为玩家当前维度；`want` 支持 `self`, `blocks`, `entities`, `inventory`, `window`；`include_props` 决定方块属性是否附带。块观测从玩家眼位起算，只遍历已加载的连通空气与无碰撞流体。空气用 `air_spans: [x,z,yMin,yMax][]` 表达，端点包含；没有证据的格子不等于空气。 |
| `/events` | `GET` | 游标拉取 `?epoch=E&seq=S&max=N`（断线补齐用）；每条事件带 `dimension` |
| `/stream` | `GET` | **新增 SSE 长连接** (`text/event-stream`)：`self_tick` 每 tick（20Hz）推送，`block_changed` / `entity_delta` / `inventory_changed` / `window_changed` 有变更即推；变更帧带 `dimension` 与 `(epoch, seq)`（`inventory_changed` / `window_changed` 不含 `dimension`）。独立写线程 + 每连接有界队列，慢连接丢帧并置 `reset_required`，不得占用 `HttpApi` 的请求线程池；支撑 TS 侧实时 `SurfaceShell` 与 `≤150ms`（3 tick）Guard 抢占 |
| `/raycast` | `POST` | **新增权威视线检测**：入参 `{ player, target_pos?, face?, max_distance? }`，在服务端线程调用 `level.clip(new ClipContext(from, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, player))`（1.20.1 没有 `clip(Block, Fluid)` 重载）；方块命中后把射线终点截到 `BlockHitResult`，再调 `ProjectileUtil.getEntityHitResult(player, from, clippedTo, aabb, filter, distSqr)` 取视线内最近实体（`level.clip` 本身只返回方块）；返回 `RaycastResult` 的 snake_case 形式 `{ block?, entity?, clear_to_target? }`（见 §3.6），不再另立命中字段 |
| `/recipes` | `POST` | **新增权威配方查询**：入参 `{ item, include_smelting?: boolean, by_ingredient?: boolean }`，读取 `server.getRecipeManager()` 返回所有 2×2 / 3×3 合成配方（含精确槽位布局与 tag 展开）、熔炉/高炉/烟熏炉烧炼配方及标准燃料燃烧 tick 表；每条烧炼配方的 `cookingTicks` 由服务端给出 |
| `/tool_eval` | `POST` | 入参 `{player, dimension, targets:[{pos, expected}]}`（线协议 snake_case）；一次主线程任务核验暴露与状态并评估实际槽位/空手，返回 `ToolCapabilityFact`；epoch、目标或库存无法确认时为 Unknown。无 `block_id` 旁路 |
| `/place_eval` | `POST` | 入参 `{player, dimension, pos, current, expected, clear_target, allow_move, sneak}`；主线程复核目标状态，在已加载表面壳上用原版 `BlockItem` 只读验证候选，返回物品与 `plans: [{ref_pos, face, hit_uv, look_dir, sneak, stand_at?}]`。`clear_target` 只在求值中假设已观测目标为空气，不改世界；`stand_at` 缺省表示当前位置。没有可行方案时返回空数组与原因，不暴露被遮挡的方块。 |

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
  fluid?: { kind: 'water' | 'lava' | 'other'; amount: number; falling: boolean; source: boolean }; // 仅流体格（含含水方块）；流向只看它
}

export interface ItemMeta {
  damage?: number;
  maxDamage?: number;
  maxStack?: number;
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

内部 body 动作沿 BodyPort 四个通道组织，BodyLease 只负责控制权；外部 MCP 采用 §9 的固定分组路由，不把三者混为同一接口。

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

/** 双端共用的移动策略；缺省值只在本类型定义一次。 */
export interface WalkProfile {
  allowSprint?: boolean;   // 默认 true
  maxDrop?: number;        // 默认 3 格
  allowWater?: boolean;    // 默认 false；true 时只放行水，不包含岩浆
}

/** 非正数/非有限值拒绝；显式值覆盖默认值，随后受各自硬上限截断。 */
export interface ActionBudget {
  stallTicks?: number;    // 默认 60；仅用于有可观测中间进度的动作
  maxTicks?: number;      // 默认 1200；持续有进展也不能超出
}

export interface WalkOptions {
  range: number;
  maxNodes?: number;        // 默认 20000；不是路径段数
  thinkTimeoutMs?: number; // 默认 300ms；同步算路时 serverTick 不会推进
  profile?: WalkProfile;
  signal?: AbortSignal;
}

export interface WindowOpOpts {
  expectedWindowId?: number;
  signal?: AbortSignal;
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
    /** 固定 canDig=false/canPlace=false/allowParkour=false/canOpenDoors=false；寻路前必须快速预检，无解立刻返回 no_path */
    walk(pos: Vec3, opts: WalkOptions): Promise<Receipt>;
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
    click(menuSlot: number, mode: ClickMode, hotbar?: number, opts?: WindowOpOpts): Promise<Receipt>;
    button(buttonId: number, opts?: WindowOpOpts): Promise<Receipt>;
    rename(text: string, opts?: WindowOpOpts): Promise<Receipt>;
    trade(index: number, opts?: WindowOpOpts): Promise<Receipt>;
    /** 只发关窗包，零策略；光标处理上收到 L1 body.window.close */
    close(opts?: WindowOpOpts): Promise<Receipt>;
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

/** 已见观测版本；用于 stale_intent 判断，不替代事件游标。 */
export interface ObservationVersion {
  epoch: number;
  seq: number;
  serverTick: number;
  intervention: number; // 本实例的安全干预计数；不与 SSE epoch/seq 比大小
}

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
  /** 短小、已裁剪的附加事实；超字符预算时由输出副本标 omitted，不改内部事实。 */
  data?: unknown;
}

export interface AmbientHud {
  tick: number;
  observationVersion: ObservationVersion;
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
  | { op: 'map' | 'filter' | 'sort_by' | 'any' | 'every'; source: Expr; as: string; expr: Expr; order?: 'asc' | 'desc' }
  | { op: 'grid3d_expand'; origin: Expr; grid: Expr; order?: 'y_asc_nearest' | 'y_asc' | 'y_desc'; skipNull?: boolean }
  // pattern 为 string[][]（字符画）或 number[][]（0 忽略，其余按数字顺序执行）
  | { op: 'grid2d_expand'; origin: Expr; facing: Expr; pattern: Expr; order?: 'numeric' | 'row_major' }
  | { query: QuerySpec };                   // 纯只读世界查询，支持三值逻辑

// pos = 脚底精确浮点坐标；feet_cell = 整数格；air_ticks / air_pct 对应 SelfState；time_of_day 是 dayTime 的 'day'/'night' 派生串
export type SelfField =
  | 'pos' | 'feet_cell' | 'hp' | 'food' | 'air_ticks' | 'air_pct' | 'on_ground' | 'attack_cooldown'
  | 'window_id' | 'held_item' | 'held_durability_left'
  | 'tick' | 'yaw' | 'pitch' | 'facing'
  | 'in_lava' | 'in_water' | 'block_light' | 'sky_light' | 'light'
  | 'dimension' | 'weather' | 'time_of_day' | 'day_time' | 'effects' | 'sneaking' | 'game_mode';

export type QuerySpec =
  | { kind: 'self'; field: SelfField }
  | { kind: 'block'; pos: Expr }            // 返回 BlockSpec | unknown
  | { kind: 'match_block'; pos: Expr; expect: Expr } // 返回 Tri（支持 BlockSpec 部分属性匹配与 TagSelector）
  | { kind: 'block_prop'; pos: Expr; prop: 'is_solid' | 'is_fluid' | 'is_air' | 'is_hazard' | 'is_ore' } // 官方碰撞箱 + HazardRegistry
  | { kind: 'crosshair'; maxDist?: Expr }   // 最近一次准星 raycast 的 { pos, face, block }；位置/视角变化后 Unknown
  | { kind: 'inv_count'; item: Expr }       // 返回 number | unknown
  | { kind: 'inv_slot'; invSlot: Expr }     // 返回 InvItemStack | null | unknown
  | { kind: 'window_slot'; menuSlot: Expr } // 返回 WindowSlot | unknown
  | { kind: 'cursor' }                      // 返回 ItemStackData | null
  | { kind: 'find_slot'; scope: 'inv' | 'window_container' | 'window_player'; item?: Expr; empty?: boolean; exclude?: Expr } // window_container 无 invIndex；window_player 有 invIndex；exclude 为槽位集合
  | { kind: 'object_cells'; handle: Expr; surfaceOnly?: boolean }
  | { kind: 'area_cells'; anchor: Expr; size: Expr; offset?: Expr }
  | { kind: 'exposed_blocks'; match?: Expr; radius?: Expr } // SurfaceShell 已暴露方块（match 为 TagSelector 或 BlockSpec）
  // filter 默认 radius 由调用方给出；filter 字段求值为 null 时跳过该过滤条件；inFovDeg 是与玩家视角轴的夹角上限；sortBy 默认 dist，'angle' 即离准星夹角最小优先
  | { kind: 'entities'; filter?: { type?: Expr; hostile?: Expr; radius?: Expr; inFovDeg?: Expr }; sortBy?: 'dist' | 'angle' }
  | { kind: 'nearest_hostile_dist' }
  | { kind: 'hazard_adjacent'; kindFilter?: 'any' | 'lava' | 'fire' | 'fluid' } // kind 由 HazardRegistry 唯一匹配；中心格未知则 Unknown，中心开放时按暴露观测排除不可隐藏的相邻危险
  | { kind: 'entity_alive'; entityId: Expr };

export interface GuardSpec {
  id: string;
  when: Expr;                               // Scoped guard 安全极性：true = 安全；false 触发中断或干净刹停
  mode?: 'trip' | 'halt';                   // 默认 'trip'（P1 抢占报错）；'halt' 仅刹停本步并干净返回 completed + data.haltedBy
  onUnknown?: 'ignore' | 'trip';            // 默认 'trip'（连续 3 tick unknown 才 fail-closed，见 §6.1）
}

export interface GuardRef {
  ref: string;                              // 引用 lib.guard.* 命名模板
  params?: Record<string, unknown>;
  id?: string;
  mode?: 'trip' | 'halt';
  onUnknown?: 'ignore' | 'trip';
}
export type GuardInput = GuardSpec | GuardRef;

export interface GuardTemplate {
  name: string;                             // `lib.guard.*`
  description?: string;
  params?: Record<string, ParamSchema>;
  guard: GuardSpec;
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
  maxTicks?: number;            // 未指定则不限制总 tick
  maxWallMs?: number;           // 未指定则不限制总墙钟时间
}
// 硬上限 10000 步 / 24000 tick / 600000 ms（ResidentConfig.flowHardLimit）；调用方可在硬上限内调大。

/** 四种单元格构造器（object_cells / area_cells / grid2d_expand / grid3d_expand）的统一输出元素。 */
export interface Cell {
  pos: Vec3;
  spec?: BlockSpec;
  index: number;                // 构造顺序，供 sort_by 缺省排序
}

```

对象字面量有两种等价写法：显式 `{ object: { ... } }`，或在**不含保留键** `var` / `op` / `query` / `array` / `object` 时直接写裸对象。JSON/YAML 允许裸对象；`Expr` 的类型只描述**规范化后**的形状——求值器与静态校验在进入 `Expr` 前把裸对象改写为 `{ object: ... }`（逐键递归），代码里手工构造 IR 时仍写显式形式。§8.2 的示例用裸对象；保留键与非保留键混用直接拒绝。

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
  blocks?: Array<{ pos: Vec3; spec: BlockSpec; exposed?: boolean; solid?: boolean }>;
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
  id: string;               // 服务端 RecipeManager 的稳定注册 ID；recipes 按该 ID 排序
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

/** 一次查询一批已观测目标；不提供绕过观测的 block_id 分支。 */
export interface ToolCapabilityRequest {
  dimension: string;
  targets: Array<{ pos: Vec3; expected: BlockSpec }>;
}

export interface ToolCapabilityFact {
  cursor: EventCursor;             // 绑定服务端重启 epoch 与本次事件高水位
  dimension: string;
  serverTick: number;
  inventory: InvItemStack[];        // 与评估在同一主线程任务内读取的实际非空槽位
  targets: Array<{
    pos: Vec3;
    spec: BlockSpec;
    requiresCorrectToolForDrops: boolean;
    tools: Array<{
      invSlot: number | null;       // 0..40 为实际物品；null 为显式空手候选
      correctForDrops: boolean;
      baseDestroySpeed: number;
    }>;
  }>;
  caveat: 'base_destroy_speed_only';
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
  /** 只读能力出口；只在已观测目标/玩家实际槽位上取值，缺失或版本不匹配返回 Unknown。 */
  toolEval(req: ToolCapabilityRequest): Promise<MaybeFact<ToolCapabilityFact>>;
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
  /** 服务器 day time（累计 tick，可能超过 23999）；time_of_day 与 HUD 由它派生。 */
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
  sneaking: boolean;      // 服务端实际姿态，供风险策略读取
  gameMode: 'survival' | 'creative' | 'adventure' | 'spectator';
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
  focus?: 'general' | 'mining' | 'building' | 'combat' | 'farming';  // 默认 'general'；只改变投影偏好，不改变稳定句柄
  filter?: TagSelector;
  maxChars?: number;                          // 缺省随 detail：brief 1200 / standard 3200 / voxel 不限
}

/** 显示偏好；不得改变稳定句柄、对象集合或能力事实。 */
export interface ProjectionConfig {
  background?: TagSelector; // 仅折叠高频且非显式关注的对象，不凭 ID 推断人为/天然
  categories?: Record<string, TagSelector>; // 展示分类，不是新的权威方块注册表
  focusWeights?: Record<string, number>;
  hudRadius?: number;        // 默认 12
  hudDropRadius?: number;    // 默认 8
  hudMaxChars?: number;      // 默认 600
  hudEntityIds?: number[];  // 额外关注的已观测实体；仍受 hudRadius 与字符预算约束
}

/** 只在 self_tick 推进一次；previous 不跨 epoch、维度或失鲜边界。 */
export interface RuleSample {
  self: SelfState;
  serverTick: number;
}

export type SessionResponse =
  | { kind: 'notify' }
  | { kind: 'preempt' }
  | { kind: 'reflex'; flow: string; params?: Record<string, Expr>; whenBusy: 'notify' | 'preempt' };

/** 在同一 P0 scope 内由装配层回调 Flow；不引入另一套计划 AST。 */
export interface ReflexRequest {
  flow: string;
  params: Record<string, unknown>; // 触发时已绑定/求值，不能混入尚未绑定的词法变量
  budget: FlowBudget;
}
export type ReflexExecutor = (request: ReflexRequest, signal: AbortSignal) => Promise<ActionResult>;

export interface SessionWatchSpec {
  kind: 'session';
  when: Expr;              // true = 触发，普通 QuerySpec 读取当前 WorldStore
  rearm: Expr;             // 明确重武装条件；可引用 previous/current RuleSample；false 表示不自动重武装
  response: SessionResponse;
}

export interface SurvivalRuleConfig {
  id: string;
  enabled?: boolean;       // 默认 true；spec 直接复用 watch.add 的契约
  spec: SessionWatchSpec;
}

export type OrdinaryWatchSpec =
  | { kind: 'predicate'; predicate: Expr }
  | { kind: 'timer'; afterTicks: number | Expr }
  | { kind: 'at_tick'; serverTick: number | Expr }
  | { kind: 'any_of'; branches: OrdinaryWatchSpec[] };

export type WatchSpec = OrdinaryWatchSpec | SessionWatchSpec;

/** L3 参数的闭合 Schema：静态校验、运行时入参校验、inspect 文档共用。 */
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

以下语义冻结：

1. **`basis(facing: CardinalDir)`** 只接受四向正交罗盘，静态校验拒绝斜向输入；表见 §5.2。
2. **`match_block(actual, expect)`**：规范化 `minecraft:` 前缀后 `actual.id === expect.id`；`expect.props` 缺省或为空对象时匹配任意状态；非空时做**严格字符串子集匹配**（`Object.entries(expect.props).every(([k, v]) => actual.props?.[k] === String(v))`），不作隐式数值转换。
3. **`act.block.mine` 与 `act.block.place` 的参数统一为 `target: Target`**；`place` 自行把 `target` 解析成具体 `Vec3`，因此 `{ kind: 'cell', pos: { var: cell.pos } }` 两处通用。`cell` 的 `pos` 允许浮点，解析时统一 `floor` 成整数格，并在回报的 `data.resolvedPos` 里给出实际格。
4. **`QuerySpec` 的未知传播**：所有查询返回 `T | Unknown`。`WorldStore` 未就绪、连续 >10 tick 无 `self_tick`、坐标未加载或超出当前维度壳、`handle` 过期，任一成立即 `Unknown`；`Expr` 算子遇 `Unknown` 一律传播，仅 Kleene `and`/`or` 短路与 `coalesce` 例外。
5. **参数 Schema 单一来源**：`@mc-agent/schema` 的 `paramSchemaToJsonSchema`、`validateParamValue` 与 `validateFlowParams` 共同实现 ParamSchema 契约。四向 cardinal_dir、完整 block_spec（含字符串 props 与 fluid）、递归 nullable、闭合对象/required/default 的语义必须一致；Flow 静态检查、运行时和按需文档复用它们，不在 MCP 层重写展开器。紧凑 MCP Schema 只描述路由封装，不再逐项展开 Flow params。
6. **回执码到失败原因的映射**：`Receipt.code` 是驱动回执，`FailureReason` 是回报原因，映射固定为 `blocked_by → blocked_by_obstacle`、`busy → precondition_failed`、`invalid_window → precondition_failed`、`error → backend_error`，其余同名直通。

### 3.7 权威方块/工具能力与版本绑定

* **唯一出口**：`/tool_eval` 经 `WorldPort.toolEval` → Observer adapter → `WorldStore.toolCapability` 使用；L2 与投影不得直接访问 HTTP。请求显式携带当前维度和一批已知坐标/完整期望状态，服务端一次评估实际背包候选及空手。玩家名沿用 Observer 适配器配置，在 HTTP 层补入 player，调用方的 L2/投影不能切换玩家。
* **服务端边界**：在同一个主线程任务内，用与 `/snapshot` 相同的已加载、距离与暴露判定检查每个坐标，核对 `expected`，然后读取真实 `BlockState` 和玩家实际库存。不信任客户端声称“已观测”，不加载区块、不泄露埋藏块、不自动选工具；任一目标不可确认时该请求返回 Unknown。批量数有服务端配置上限，超限拒绝，不静默截断。
* **评估含义**：每个候选来自实际槽位的 `ItemStack`，空手用 `ItemStack.EMPTY`；`correctForDrops = !state.requiresCorrectToolForDrops() || stack.isCorrectToolForDrops(state)`，`baseDestroySpeed = stack.getDestroySpeed(state)`。资格与速度分开，前者不等于“最快”，后者不是含全部附魔/效果/水下条件的最终耗时。该端点不推导耕地、剥皮或右键交互能力，不承诺所有 Mod 无条件兼容。
* **版本与副作用边界**：结果绑定 `{cursor.epoch, dimension, pos, spec, inventory}`。不另造未进入观测协议的 targetVersion/inventoryVersion 计数器。使用前核对当前新鲜事实、目标完整状态和实际工具物品/元数据；换槽后按真实槽位重绑定。epoch、维度、目标或相关库存变化使旧结果失效。动作产生的正常破块/消耗不是“能力版本错误”，仍由既有 checkpoint/diff 确认效果。
* **缓存与补取**：`WorldStore` 按 epoch、完整 BlockState 指纹及库存候选指纹复用基础能力，批量合并相同请求；重同步、相关事实变化时失效。纯 Expr、HUD 和默认内存壳投影只读缓存，缺失显示 Unknown，不在读路径隐式发 HTTP。显式异步能力调用及 WorldStore 事件处理负责有界补取，缺失不引入逐格 HTTP 循环。
* **共用与删除**：`act.block.mine`、目标相关的自动装备和投影共用结果，删除 `TOOL_IDS`、材质名等级表、投影 `toolFor` 与测试回退。`needTool` 表示是否要求正确工具，`haveTool` 表示库存是否存在合格候选，二者可为 Unknown，不再用猜测的工具类别字符串。普通装备食物、方块、护甲不依赖破块能力。耕地/剥皮用服务器实际存在的 `minecraft:hoes`/`minecraft:axes` 标签，缺失返回证据不足。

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
* 双端共用 `WalkProfile`：`allowSprint` 默认 `true`、`maxDrop` 默认 `3`、`allowWater` 默认 `false`；`allowWater: true` 只放行水，不包含岩浆。固定 `canDig=false`、`canPlace=false`、`allowParkour=false`、`canOpenDoors=false`，开门动作只在 L2 执行。
* 驱动只接收 WalkProfile，不接收 bridgeBlocks 或破坏/放置授权；选材与地形改造由 L2 的 goto 负责。
* 先同步调用 `bot.pathfinder.getPathTo(moves, goal, resolved.thinkTimeoutMs)` 做 **Fail-Fast 预检**：若 `res.status !== 'success'` 立刻返回 `{ accepted: false, code: 'no_path' }`，绝不盲走。profile/搜索/执行预算从 schema 共享默认解析入口取得，结合会话配置后下传；两端不得另设一组默认值。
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

1. **`EventBus`**（world 所有的进程内类型化发布/订阅总线）：
* 订阅 `WorldPort.stream()`（SSE 长连接，断线自动用 `(epoch, seq)` 重连补帧，若 `reset_required` 则触发全量重同步）。命名映射固定：线协议 `reset_required` ↔ TS 字段 `resetRequired` ↔ EventBus 事件名 `'stream_reset'`，不再新增别名。
* 广播事件：`self_tick`、`block_changed`、`inventory_changed`、`window_changed`、`entity_delta`、`stream_reset`。
* kernel 的 `RuleRuntime` 是 Session 规则、Scoped guard、普通 watch 共用的唯一底座：负责事件订阅、Expr 求值、注册/注销、稳定 ID 与新鲜样本；它不决定安全极性，由三个上层组件分别解释。
* 不设独立 20Hz 安全轮询；规则只在新鲜事件批次上求值，失鲜停机使用已有 WorldStore 截止通知。相同事件批次内同一规则至多产生一个响应。

2. **`WorldStore`**（唯一内存状态源，挂在 `ResidentRuntime` 实例上）：
* 持有：`self: Fact<SelfState>`、`inventory: Fact<InvItemStack[]>`、`window: Fact<WindowState>`、`entities: Map<number, EntityFact>`、`tags: TagTable`、`shells: Map<string, SurfaceShell>`（按维度隔离，活跃壳 = `shells.get(self.value.dimension)`）、`discoveries: Map<string, DiscoveryGraph>`、`toolCapabilities: ToolCapabilityCache`。
* 只读能力出口统一为 `raycast()`、`recipes()`、`scanExtended()`、`toolCapability()` 四条；bootstrap/resync/壳补采属于已有状态维护生命周期，不是供调用方绕行的新 API。四者都封装 `WorldPort`，L2 **不得**直接访问 `WorldPort` 或 HTTP。
* **`SurfaceShell`**：每维度一个壳，保存暴露格与列压缩空气证据。服务端常规连通域水平半径 24，眼位上下各裁 17 格，并与请求窗口及建造高度相交。块事件可能改变远端连通性，合并补采期间撤销旧壳证据；刷新失败时相关事实为 Unknown，不得以历史块事件恢复占用事实。动作等待相关壳补采后再消费新地板等事实。半径 ≤ 24 的观测和规划只读内存；显式扩展扫描才经 `WorldStore.scanExtended()` 发一次请求并标 `extended: true`。

3. **`HazardRegistry`**（全系统唯一危险判定与危险源登记）：
* 基于服务端官方 Tag（`minecraft:fire`, `minecraft:campfires`, 伤害源相关标签等）+ 明确流体/伤害块集合（`lava`, `flowing_lava`, `magma_block`, `cactus`, `powder_snow`, `sweet_berry_bush`），统一提供 `isHazard(spec)`、`isFluid(spec)`、`fluidFlowDir(shell, pos)` 与 `sourcesAt(shell, pos)`。`fluidFlowDir` 只按服务端 `fluid.amount` 的梯度算，不读 `props.level`。
* 本类是危险判定的唯一实现：`QuerySpec` 的 `block_prop: 'is_hazard'` 直接调用它。危险源的激活状态读取实际 props/流体事实（如 campfire.lit），wither_immune 不能当作通用无危险标签。风险接受不是硬删除危险，而是由效果/装备等观测与显式策略裁决；策略只能改变响应，不能改写危险源事实。

4. **`StateDiffEngine`**：
* 提供 `checkpoint(): StateCheckpoint`（从 `WorldStore` 读当前 `eventSeq`，不另存游标；捕获背包、窗口、实体血量、自身状态与 8 格内掉落物的快照）。
* 动作结束调用 `diff(cp: StateCheckpoint): WorldDelta`，零重复代码产出唯一标准 `WorldDelta`。
* 现有 `packages/execution/src/contract/engine.ts:16-17` 的两个模块级 `let`（`changeCursor`、`changeBaselineReady`）必须迁入该实例，遵守 §1.1-7。

5. **`ObservationProjector`（观测中间抽象层）**：
* 负责将 `WorldStore` 的原始表面壳投影为三档 LOD 视图 + 伴随式 HUD：
* **`buildHud(alerts, intervention)`**：每次工具返回强制附带，严格控制在 `ProjectionConfig.hudMaxChars`（默认 600）内；`threats` 按配置的 hudRadius（默认 12）过滤敌对/投射物与额外关注实体，`dropsNear` 按 hudDropRadius（默认 8）过滤；超出按该优先级裁剪输出副本并标 `omitted`。内部短 `alert.data` 保留，不能因输出裁剪丢失安全事实。intervention 从装配层只读传入，world 不导入 kernel；观测版本的前三项仍只由 WorldStore 提供。
* **`projectLook(params: LookParams)`**：
* `detail = 'brief'`（默认半径见 §3.6；与壳对齐，零参调用零 HTTP）：按 8 罗盘扇区 + `up/down` 聚合地貌高度差、主地表方块、流体/洞口、重要资源（矿/树/功能块/生物）计数，`maxChars` 缺省 1200（见 §3.6）。
* `detail = 'standard'`（**默认档位**，半径见 §3.6）：
* **投影偏好**：背景折叠标签、功能类别权重、`focus` 与 HUD 半径/关注目标统一由 `ProjectionConfig` 提供。它们只改变投影的显示与排序，不改变稳定句柄、对象集合或能力事实。
* **语义对象聚合**：对其余暴露块做连通分量聚合，按偏好权重排序；每个句柄保留维度、暴露格组成/ID 指纹，不能退化成只有 `anchor + id`。`anchor` 是该对象最近的暴露格，`bbox` 是精确包围盒，二者可直接作几何施工锚点。
* 每个对象附带便宜 Affordance：`{ handle, label, anchor, size, dir, edgeDist, bbox, touchable, losHint, needTool, haveTool, stateSummary?, hazardsAdjacent? }`。`needTool`/`haveTool` 只来自 `WorldStore.toolCapability()`，缺失为 Unknown；禁止按材质名或工具表猜测。
* 受 `maxChars` 硬预算控制（默认值唯一定义在 §3.6 `LookParams`），超出自动截断低显著性尾部并标 `omittedCount`。
* `detail = 'voxel'`（默认半径/高度见 §3.6）：裁剪 3D 字符层切片（`.` 已观测空气、`#` 未观测/埋藏未知、`@` 自己、字母按 `legend` 映射、水/岩浆标出流向或 `level`），另附一张**稀疏 `stateOverrides` 表**（只列具有非默认属性的关键格，如楼梯朝向、半砖上下、门开关、作物 `age`）；流体格标 `fluid.amount` 与由它算出的流向。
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

抢占仲裁表（唯一）：**P0** 用户 `body.motion.stop`、观测失鲜强制停机与受控空窗反射执行，无条件抢占 P1–P3；**P1** Flow 作用域 `guard` 与默认生存 Session 规则的中断请求，抢占 P2/P3、不抢 P0；**P2** `watch`（`policy:'preempt'`），抢占 P3；**P3** 正常 L1/L2/L3 动作与自身 `ProgressWatchdog`，同级互斥（返回 `busy`）。

1. **`BodyLease`（可抢占独占身体锁）**：

继续复用已实现的 `acquire`、`runScoped`、`runStep`、`runCleanup`、`preempt` 和 `stop`，不因引入规则引擎再造一套停机回执或租约。`preempt(priority, reason, detail): Promise<void>` 成功返回表示底层已停机、旧执行已退出；失败拒绝 Promise，被中断动作保留原 guard/budget/cancel 原因并附停机失败证据；用户 stop 自身失败返回 backend_error，不误报 stopped。

* `BodyLease` 是全系统唯一物理停止入口。所有规则、看门狗、用户急停和运行时关闭均经它执行；只有它可以调用 `BodyPort.motion.stop()`。
* 所有中断共用同一次在途 stop 与确认 barrier；拒绝/超时必须保留未确认 barrier，旧作用域可结束，但新作用域、清理副作用、反射不得在未确认时发包。后续申请或显式 stop 可以重试实际停机，确认后才放行，不永久保留已结束 holder。
* `runStep` 派生子信号。单步 `until` 或看门狗只经 `step.cancel` 结束该步并等实际停机，不反向 abort 整条 L2/L3；外层 guard、预算、用户取消向下传播。跨 barrier 后、首个驱动副作用前再检查父/子信号。
* `runCleanup` 等待同一次 stop 确认，重新读取当前窗号及光标后执行有限归位/关窗；不以普通 click 绕过作用域，也不覆盖原有 guard/budget/cancel 原因。双端窗口驱动在预测/实际发包前再次检查 `WindowOpOpts.signal` 与绑定窗号。

2. **`RuleRuntime` 与 `SessionRuleEngine`（危险事件边沿锁存）**：

* `RuleRuntime` 位于 kernel，依赖 world 的 `EventBus/WorldStore`；world 不反向依赖 kernel。Session、Scoped guard、普通 watch 共享事件订阅、Expr 求值和注册生命周期，分别解释结果，不复制事件循环。
* 启动时从唯一 `ResidentConfig.survivalRules` 预装 `SurvivalRuleConfig[]`，不按 ID 在内核中写规则。默认启用项如下；数值及响应是可编辑预设数据，不能再次出现在 Guard/L1/Reflex 实现中。

| ID | 触发 `when` | 重武装 `rearm` | 默认响应 |
| --- | --- | --- | --- |
| `sys.low_hp` | `0 < self.hp <= 4` | `self.hp > 4` 或新鲜当前 hp 小于前次 hp | 空闲执行生存微反射，忙碌 P1 中断 |
| `sys.lava` | `self.in_lava` | `!self.in_lava` | 同上；可显式关闭或用效果条件替换 |
| `sys.low_air` | `self.hp > 0` 且 `self.air_pct <= 20` | `self.air_pct > 20` | 同上 |
| `sys.creeper` | 已观测苦力怕距离 ≤4.5 | 同一查询不再有命中 | 同上 |

* 上表为可读公式，存档使用既有 Expr AST。`when` 使用当前 WorldStore 查询；`rearm` 额外绑定 `previous/current: RuleSample`，只在新鲜且 tick 推进的 `self_tick` 批次处理一次；其他事件可更新 `when`，不重复消费同一对样本。previous 不跨 epoch、维度和失鲜边界；无 previous 时引用它的条件为 Unknown。角色效果、装备等策略均经现有观测求值，不从动作名推断。
* **响应契约**：`notify` 仅入邮箱；`preempt` 在忙碌时 P1 中断，空闲时仅通知；`reflex` 引用已激活、有明确步数/tick/墙钟预算的 FlowProgram。规则在空闲时请求有界反射，在忙碌时只执行显式 `whenBusy`，同一危险事件不能先中断旧任务、再在空闲时补执行一次反射。默认 flow 引用 lib.std.reflex_survival；计划参数沿已有 Expr 绑定规则捕获，不在内核手写动作。
* **边沿锁存**：第一次新鲜 `when=true` 即锁存并响应，不要求先看到 false。锁存后持续危险、忙闲切换不再触发；`rearm=true` 才清锁，若该批次仍危险则视为一个新事件。`false` 不隐式清锁，默认预设必须显式包含脱险重武装；Unknown 不触发、不清锁。持续失鲜由独立停机机制处理。
* **持续危急期**：Session 可配置 `minRetriggerTicks`（非负整数，缺省不限制）；仅在仍危险时限制再次触发，不延迟脱险重武装，也不补发间隔内的旧事件。低血和低氧预设为 100 tick。L1 发包前检查新鲜的存活状态，死亡时保留急停、重生与必要清理。跨维度零值过渡样本不作为权威自我状态或危险边沿。
* **管理**：复用 `watch.add/remove/list`，不新增 `watch.rearm` 或另一套启停 API。删除再添加为显式重置；重复 ID 的 add 拒绝。配置重载比较完整 spec（含响应/参数），不变者保留锁存，改变者重新注册；显式禁用不会被后台启动逻辑立即补回。
* **并发与竞态**：每批多个规则独立锁存，合并通知并只发一次身体响应；忙碌时合并 P1 中断。空闲时按预设顺序选择一个反射，其他命中仍记录；在 lease 内原子确认 idle 后才可取得 P0，若被普通动作抢先占用则执行 `whenBusy`，不得以 P0 抢占新动作来补做“空闲”反射。
* **不变量保留**：关闭生存策略不关闭急停、停机 barrier、观测新鲜度、取消/窗口身份、LOS/碰撞或非透视。新鲜度使用 WorldStore 既有单次截止通知；无事件时也必须中断在途具身作用域（包括反射）及独立 `watch.await`，恢复后再次失鲜仍有效，不能依赖下一帧才停。

3. **`GuardEngine`（Scoped 连续安全约束）**：
* 维护 `GuardScope[]` 栈；Scoped guard 的 `when` 极性是 **`true` = 安全**，与 Session 规则相反。Flow 的 `guard`、`flow__run` 的顶层 `guards` 与 `act.nav.goto` 的 `guards` 只能收紧当前作用域，不能用动作名白名单或全局动作分类放宽；参数支持内联 `GuardSpec` 与命名模板引用 `GuardRef`。
* 求值只由 `EventBus` 的新鲜事件驱动，不设独立轮询定时器；`GuardSpec` 不再有 `pollMs`。
* 任一活跃 `GuardSpec` 求值为 `false`：`mode: 'trip'`（默认）走 `bodyLease.preempt(1, 'guard_tripped')` 并以中断 abort 当前任务；`mode: 'halt'` 经 `bodyLease.haltActiveStep` 执行物理停机且仅刹停当前步骤/作用域（不毒化外层作用域），由 `act.nav.goto` / `FlowEvaluator` 清理 scope 后干净返回 `completed`（含 `data.haltedBy`）。`unknown` 默认 fail-closed：连续 3 tick 仍 `unknown` 才真正触发；只有显式 `onUnknown:'ignore'` 的局部非致命守卫例外。
* `onTrip` 先关闭**自身作用域**，再在独立短预算中执行应急步骤；其他作用域、观测链路与物理约束保持不动。`onTrip` 不得把自身 guard 重新压栈后继续长任务。`halt` 触发属于预期收工条件达成，不走 emergency `onTrip`。

4. **`IdleReflex`（受控空窗反射执行）**：

* 检测与锁存全部由 Session 规则提供。`ResidentRuntime` 在 Flow 装配完成后注入 `ReflexExecutor` 回调；kernel 只认识执行请求和结果，不导入 flow/stdlib，不增加第二种 IR。
* 默认生存微反射是预设携带的有界 FlowProgram：只尝试已经证实有支撑、无阻挡且风险允许的短撤退；没有可证安全退路时可持已有盾，否则零移动返回。位置选择、手部选择和动作长度均在预设中表达，不在执行器硬编码苦力怕/岩浆分支；缺乏事实不盲目前进。它们通过 `flow.inspect` 可查看，不增加 MCP 工具名。
* 执行器复用同一 `BodyLease` 的 P0 scoped 上下文与 L1 `runStep`；Flow/L1 继承该作用域，不再另抢 P3，也不因自身版本变化触发 stale_intent。普通外部动作没有这份内部执行上下文，不能冒充反射绕过校验。
* 计划既受 Flow 总预算，也受会话反射硬上限约束；完成、拒绝、超时、用户 P0 或失鲜后均通过同一 barrier 确认停机，失败不得报成功或发下一条副作用。
* 同一危险事件只消费一次。取得 P0、旧 barrier 已确认且首个副作用即将执行时记录干预版本，终态后以新鲜事实采样结束版本；即使只部分移动或计划失败，也记录结果。告警返回实际完成部分，不能把一次反射拆成每 tick 的新事件。

5. **`ProgressWatchdog`（统一进度驱动看门狗）**：

* 复用现有事件驱动看门狗，由 L1 为每个 `runStep` 安装并在 finally 解除。motion 用实际位移，window 用同窗槽位/光标变化判断进展；generic 只使用有意义的可观测进度。
* 通过本步 `expire → step.cancel` 停机，不直接 preempt 外层作用域。没有可观测中间进度的 mine 不使用停滞计时误杀慢挖掘，仍受 `maxTicks`、Flow 总预算、取消与失鲜约束。
* `ActionBudget` 的单次值覆盖会话默认，再受硬上限截断；不能延长父 Flow 已剩余的预算。所有订阅退出时解除，不增加独立轮询循环。

6. **`WatcherManager`（普通后台世界监视器）**：
* 管理 `watch.add(id, spec, policy)` 注册的普通监视器；Session 规则使用同一注册底座但由 `SessionRuleEngine` 解释。
* `predicate` 监视（如 `block(furnacePos).props.lit == "false"`、`block(cropPos).props.age == "7"`、`self.time_of_day == "day"`）；
* `timer` 监视（精确按 `serverTick >= targetTick` 触发，如烧 4 个铁 = `startTick + 800`；`afterTicks` 可为 `number | Expr`）；
* `at_tick` 可为 `number | Expr`；`any_of` 组合监视（如 `timer(800) OR furnace.lit == false`，谁先到触发谁并自动撤除该一次性 Watcher）。
* 普通 predicate/any_of 缺省 `trigger: 'edge'`，注册时保存当前确定基线，随后 false→true 触发；`trigger: 'level'` 不武装基线，若当前已为 `true` 则立即可触发。Unknown 不覆盖上次确定状态。timer/at_tick 独立按到期触发，timer(0) 可立即触发。once=true 命中即移除；once=false 在确定 false 后重新武装，初始 true 不在 edge 模式下制造假边沿。它们不使用 Session 的响应或重武装状态机。
* `policy: 'notify'` 写入 `alerts` 邮箱随下次工具返回带给 LLM；`policy: 'preempt'` 走 `bodyLease.preempt(2, 'watch_preempted')` 打断当前动作并交还控制权。默认 `policy = 'notify'`、`once = true`。
* 同一时钟也驱动 `motion.steer` / `hand.hold` 的 `until` 判定：每收到 `self_tick` 或相关变更帧求值一次，命中即在 P3 内自行停止；`until` 是继续条件而非安全条件，未知时继续直到 `ticks` 到期。

7. **`stale_intent` 与已见观测版本**：

* `hud.observationVersion` 为 `{epoch, seq, serverTick, intervention}`。前三者是世界观测，intervention 是本 Resident 实例的单调干预计数；与 SSE epoch 或 tick 不直接比较。Session 中断或反射可能改变身体时推进一次，反射终态再推进一次，记录起止；不能仅凭“同一 tick/seq”认定没有发生干预。
* 外部工具调用在进入时捕获最后交付的 `intervention`；结果交付前以实际采用的新鲜事实和当前干预计数组成一个票据。只因世界自然经过若干 tick 不判陈旧。存在调用方未见的安全干预时，最外层调用第一次进入具身执行前返回一次 `blocked/stale_intent` 和当前 HUD，更新已交付票据；L2/Flow 的内部子步不重复执行这份外部准入，纯只读 Flow 不因未消费的具身意图被拦。
* 反射尚在执行时，外部普通动作返回 busy，不将中间观察当作已经确认的反射终态；用户 stop 同时撤销已排队及在途反射，迟到回调不能重取 P0；只有新的危险事件才可再请求。反射完成后的新票据仍需交付一次。读到终态新 HUD 或收到一次 stale 拒绝后，同一危险不再反复拦截恢复动作。事件锁存、已见票据和物理停机 barrier 各司其职。
* 只读 `obs.*`、watch 管理与等待、用户 stop、respawn 不因旧意图阻断；session.state/join/leave/chat/command 属元操作，同样不走这份意图门禁。它们仍遵守自己的取消、生命周期与权限契约。此处是接口类别约束，不重建“防御动作”名单。
* 普通动作的执行前检查保留：当前观测可读、Scoped 条件、未撤销信号、停机已确认、窗口身份和物理合法性；Session 已锁存的危险不再作为静态准入门禁。内部反射/清理同样受这些物理约束。
* `reflex_triggered` 仅用于干预记录和告警；Session 生存中断使用 `guard_tripped`，普通 watch 使用 `watch_preempted`，失鲜使用 `insufficient_evidence`，预算和用户取消保留各自原因。

### 6.2 L1 原子动作全表（命名空间 `obs.* / body.motion.* / body.hand.* / body.window.* / body.session.* / watch.*`）

| 动作名 | 核心参数 | 语义与断言规则 |
| --- | --- | --- |
| `obs.look` | `{ detail?: 'brief'\|'standard'\|'voxel', radius?, height?, focus?, filter?, maxChars? }` | 默认值见 §3.6 `LookParams`；不占身体锁 |
| `obs.inventory` | `{ detail?: 'summary'\|'slots' }` | 默认 `detail='summary'` |
| `obs.inspect` | `{ target: InspectTarget }` | 查看单目标全量状态/6面LOS/当前打开窗口所有槽位与属性 |
| `obs.raycast` | `{ maxDistance?: number }` | 准星所指方块的精确 `{ pos, face, block }` 与实体；几何施工的唯一"我指着哪"入口 |
| `obs.recipes` | `{ item, includeSmelting?: boolean, recipeIndex?, preferIngredients? }` | 返回权威配方并自动对照背包计算 `missing`；与 `act.work.craft` 共用选中配方身份 |
| `obs.memory` | `{ query?, kind?, radius?, includeStale? }` | 读取 `DiscoveryGraph`（明确标 `source: 'memory'`） |
| `body.motion.aim` | `{ target: Vec3 \| { yaw, pitch } \| Target }` | `controlOnly: true` |
| `body.motion.steer` | `{ controls: ControlFlags, ticks?: number, until?: Expr, budget?: ActionBudget }` | `ticks` 默认 100（5 秒）防无限运行；底层 20Hz 输入驱动；`until` 由内核监听 `EventBus` 命中即 `stop()` |
| `body.motion.walk` | `{ target: Target, range?: number, profile?: WalkProfile, maxNodes?, thinkTimeoutMs?, budget?: ActionBudget }` | 纯步行（调 `BodyPort.motion.walk`，严禁改地形）+ `ProgressWatchdog`；双端共用 `WalkProfile` |
| `body.motion.track` | `{ entityId: number, ticks?: number, until?: Expr, budget?: ActionBudget }` | `ticks` 默认 100；20Hz 闭环锁头跟踪实体；受 `GuardEngine` 与 `AbortSignal` 实时抢占 |
| `body.motion.stop` | `{}` | 经 BodyLease.stop 确认 P0 停机；失败不得放行新动作 |
| `body.hand.select` | `{ slot: 0..8 }` | 切换快捷栏 |
| `body.hand.mine` | `{ pos: Vec3, face?: Face, budget?: ActionBudget }` | 内核先调 `WorldStore.raycast()` 确认合法 LOS 与最佳暴露面，再调 `BodyPort.hand.mine`；**禁穿墙、禁自动挖挡路块**；权威校验 `block@pos == air`；能力只来自 `toolCapability` |
| `body.hand.use_block` | `{ pos: Vec3, face?: Face, hitUv?: [number, number], hand?: Hand, sneak?: boolean }` | 精细右键方块（半砖上下、楼梯朝向、潜行贴箱放块、开窗、去皮、锄地、骨粉、倒水） |
| `body.hand.use_entity` | `{ entityId: number, hand?: Hand, sneak?: boolean }` | 右键实体（喂食、剪毛、挤奶、骑乘、开交易） |
| `body.hand.attack` | `{ entityId: number }` | 单次挥击（先 `aim` 到实体中心） |
| `body.hand.hold` | `{ hand?: Hand, ticks?: number, until?: Expr, budget?: ActionBudget }` | `ticks` 默认 100；按住使用（吃/喝/拉弓/举盾），`until` 满足或 `ticks` 到即松手 |
| `body.window.click` | `{ menuSlot: number, mode: ClickMode, hotbar?: number, expectedWindowId?: number }` | 原版协议单次槽位点击（7 种原生模式）；普通槽位等 1 tick，结果槽等更新或超时；权威校验读服务端窗口事件，`expectedWindowId` 绑定本动作窗口 |
| `body.window.button` | `{ buttonId: number, expectedWindowId?: number }` | 点击窗口按钮（附魔/切石/织布） |
| `body.window.rename` | `{ text: string, expectedWindowId?: number }` | 铁砧重命名 |
| `body.window.trade` | `{ index: number, expectedWindowId?: number }` | 选择村民交易项 |
| `body.window.close` | `{ onCursorFull?: 'abort' \| 'drop', expectedWindowId?: number }` | 光标非空时先尝试内部有限 `return_cursor` 归位；无空位则按 `onCursorFull`（默认 `'abort'`）放弃或丢弃，再调 `BodyPort.window.close()`。`return_cursor` 只是内部清理原语，不暴露普通调用 |
| `watch.add` | `{ id: string, spec: WatchSpec, policy?: 'notify'\|'preempt', once?: boolean }` | 注册普通监视器或 `kind:'session'` 生存规则；Session 规则的 `true` = 危险 |
| `watch.remove` / `watch.list` | `{ id? }` | 管理注册；remove 后 add 可显式重置 Session 锁存 |
| `watch.await` | `{ ids?: string[], until?: Expr, maxTicks: number, guards?: GuardSpec[] }` | 受 Scoped 安全监视保护的主动等待 |
| `body.session.state` / `body.session.chat` / `body.session.command` / `body.session.respawn` / `body.session.join` / `body.session.leave` | state 无参；chat `{message}`、command `{command}`、join 连接参数，其他无参 | 连接与元操作；不因旧意图被拦截 |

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

### 7.2 L2 标准动作清单与精确实现规约

所有动作共用 `report?: 'detail' | 'compact'`（默认 detail）与 `budget?: ActionBudget`，下列签名不逐行重复。L2 总时限在同一作用域内累计，子步只使用剩余预算，不每步重新获得一份完整时限；ProgressWatchdog 仍只观察对应 L1 子步。显式预算、会话默认与硬上限的解析只做一份，不能为每种动作再写超时机制。

1. **`act.nav.goto`** `{ target: Target, range = 1.5, allowMine = false, allowBridge = false, bridgeBlocks?: TagSelector, profile?: WalkProfile, maxSteps = 64, maxNodes?, thinkTimeoutMs?, budget?: ActionBudget, guards?: GuardInput[], report = 'detail' }`（`maxSteps` 是宏观路径段数上限，不是格数；`guards` 将作用域监控挂进本轮走位/掘进期间，支持内联 `GuardSpec` 与 `lib.guard.*` 引用）
* **Phase 1 (`pure_walk`)**：优先尝试 `body.motion.walk({target, range, profile, maxNodes, thinkTimeoutMs, budget})`（零破坏）。成功直接返回。
* **Phase 2 (`terrain_nav`)**：仅当 Phase 1 返回 `no_path` 且 `allowMine || allowBridge` 为真时，才启用 `@mc-agent/stdlib` 里唯一的 `TerrainPlanner`（在当前维度 `SurfaceShell` 上跑有界 3D A*，上限 4000 节点，以统一风险策略和 profile 判定危险源；allowWater=false 时拒绝水，true 时只允许有可证支撑的涉水节点，不扩大为游泳。纯步行段遵守 maxDrop；涉及逐格改造的段仍只上下一级，不凭放宽落差规划够不到的挖掘）。它把路径切成"纯步行段 + 挖块 + 垫块"三类，逐段调 `body.motion.walk` / `body.hand.mine` / `act.block.place`；`TerrainPlanner` 无解即最终 `no_path` 并附 `blocker`（含 `fluidFlowDir`），绝不空转。
* **`bridgeBlocks`**：显式选择器优先，否则使用单一会话默认；规划阶段检查库存与支撑，水/风险约束与执行阶段共用同一判定。无可用垫块或水/岩浆风险不允许时返回 `no_path`，不得边规划边猜。
* **预算**：maxNodes 限制搜索节点（地形规划硬上限 4000），thinkTimeoutMs 限制算路墙钟耗时；budget.stallTicks / budget.maxTicks 分别限制执行停滞与单次动作总时限，不用 serverTick 给同步搜索计时。每项单次配置先覆盖会话默认，再受本项后端硬上限约束；不能延长父 Flow 的剩余预算。
* **失败边界**：不可通行、未知地形或搜索无解返回 blocked/no_path（证据未知则 insufficient_evidence），附已知 blocker/fluidFlowDir；执行预算耗尽返回 interrupted/budget_exceeded，保留已完成部分。不可把搜索时限、执行预算和地形阻挡一律压成 blocked，更不能空转。

2. **`act.inv.equip`** `{ item: string | TagSelector, dest?: 'hand' | 'offhand' | 'head' | 'chest' | 'legs' | 'feet', invSlot?: number, bestFor?: Target, prefer?: string[], report = 'detail' }`
* `item` 精确匹配或选择器确定候选；invSlot 可绑定实际槽位，此时必须执行该槽选择，不偷偷替换为另一把同 ID 工具。仅 bestFor 存在时解析已观测目标并使用 toolCapability 判断采掘资格。普通食物/方块/护甲装备不依赖目标方块能力；缺省按稳定槽位顺序选择，prefer 仅在合格候选内排序，明确请求不被隐含“省耐久”策略覆盖。
* 若在快捷栏 `0..8` 且 `dest === 'hand'`，直接 `body.hand.select(slot)`；否则通过 `body.window.click(..., 'swap_hotbar')` / `'shift_left'` 完成。`dest === 'offhand'` 在窗口 0 用标准三步左键：拿起源格 → 点 `menuSlot=45` → 若光标仍有换下的旧物就点回源格。权威断言按 `dest` 分流：`hand` → `self.value.mainHand`，`offhand` → `self.value.offHand`，`head/chest/legs/feet` → `WorldStore.inventory.value` 的 `invSlot 39/38/37/36`。
* 不保留 `TOOL_IDS`、材质等级猜测或测试回退；能力缺失返回 `insufficient_evidence` 或 Unknown，不猜“差不多能用”的工具。

3. **`act.inv.distribute`** `{ item: string, layout: Array<{ slot: number; count: number }>, clearOthers?: boolean, report = 'detail' }`
* **精准解决 36 格任意指定组合分配**。
* 参数 `slot` 为玩家逻辑格 `0..35`（内部确定性映射为窗口 0 的 `menuSlot`：`slot < 9 ? 36 + slot : slot`）。
* 阶段：校验总数充足 → 确保 `windowId === 0`（若开着别的窗口先 `body.window.close`）→ 在 `try/finally` 内：先处理当前已超过目标数的格（拿起多余），再遍历欠缺格（`body.window.click('left')` 整组放入、`body.window.click('right')` 每次 1 件；不提供 drag，见 §3.3）→ `finally` 用内部有限 `return_cursor` 保证光标剩余物品安全放回空位 → 权威断言：`WorldStore.inventory.value` 的 `invSlot 0..35` 与布局逐格精确匹配，且 `WorldStore.window.value.carried === null`。
* `return_cursor` 只是清理原语，不暴露普通 MCP 调用；点击预算以 64 块石头为例，最坏 1 次拿起 + 64 次右键 = 65 次点击。

4. **`act.block.mine`** `{ target: Target, autoApproach = true, allowModifyApproach = false, breakThrough = false, equipBest = true, report = 'detail' }`
* 解析目标并权威确认非空气 → 若距离 > 4.5 且 `autoApproach` 则调 `act.nav.goto(range: 3.5)` → `act.inv.equip({ item: 候选选择器, bestFor: target })`（能力来自 `toolCapability`）→ 调 `WorldStore.raycast()` 检查 LOS（权威，见 §3.6）：
* 直接可见 → `body.hand.mine(pos, bestFace)`。
* 被遮挡且 `breakThrough = true` → 先循环挖掉挡路块（最多 4 块，每次重读目标及邻格，按统一风险策略拒绝不允许的危险/流体暴露），再挖目标。
* 被遮挡且 `breakThrough = false` → 立刻返回 `blocked_by_obstacle`。
* 权威验证 `block@pos == air`，结果中显式附带附近新生成的掉落物列表。`correctForDrops`/基础 `destroySpeed` 只作能力与耗时参考，不是最终掉落实证；最终仍以目标变化与事件归因为准。

5. **`act.block.place`** `{ target: Target, block: BlockSpec, autoApproach = true, replaceExisting = false, sneak = true, selfOverlap: 'retreat' | 'abort' = 'retreat', report = 'detail' }`
* 先把 `target` 解析成具体 `Vec3`（`{ kind: 'cell' }` 与 `act.block.mine` 通用）；若当前已匹配 `BlockSpec` 直接报 `no_op`。
* 目标非空气需要 `replaceExisting = true`。先权威验证清除后的方案和库存，再挖除并确认目标为空气。
* `selfOverlap='abort'` 时重叠直接返回 `precondition_failed`；否则可以按权威方案走到可站立且不重叠的位置。退避高度以脚下可站立地面为准，不以目标块高度为准。
* `/place_eval` 决定支撑格、`face`、`hitUv`、朝向与站位。`sneak` 默认 `true`，不维护容器名称表。到位与选中物品后重新求值；找不到计划不发点击。
* 通过 `body.hand.use_block` 执行，只有权威观测匹配请求的 `BlockSpec` 才确认成功。

**自身垫高的边界**：跳跃垫高通过有界 L3 Flow 编排 `body.motion.steer` 与单格放置，在每层权威确认后继续；可使用 `lib.agent.pillar_up` 一类命名动作。本轮不新增 `act.nav.pillar_up` 或专用 MCP op，不放宽普通 place 的碰撞检查。

6. **`act.work.craft`** `{ item: string, count = 1, table?: Target, autoPlaceTable = false, recipeIndex?: number, preferIngredients?: string[], report = 'detail' }`
* 阶段 1 (`plan_recipe`)：调 `WorldStore.recipes()` 取权威配方，交给 `@mc-agent/world` 的唯一纯函数 `planRecipe(recipes, inventory, item, count, { recipeIndex, preferIngredients })` 选配方并算迭代次数 `times = ceil(count / yield)` 与是否需要 3×3；返回值包含选中的 recipeIndex、recipe.id 与完整 RecipeEntry；索引相对于本次权威响应中固定排序的完整 recipes 数组，不能在候选过滤后重编号。`obs.recipes` 与 `act.work.craft` 共用这一个函数，不得各算一遍。recipeIndex 显式指定时只验证该条，不静默换配方；索引只标识该次调用读取的列表，不承诺数据包重载后仍指同一配方；实际执行和结果始终绑定计划选定的 recipe.id/内容。preferIngredients 按给定顺序选择可用替代原料，不覆盖数量/共享库存扣减约束。
* 阶段 2 (`acquire_table`)：若需 3×3，优先找 `table` 参数或 6 格内可见 `crafting_table` 并 `act.nav.goto(range: 3.5)`；若无且 `autoPlaceTable = true` 且背包有工作台，自动在身旁空地调 `act.block.place`。
* 阶段 3 (`open_and_craft`)：若用工作台则 `body.hand.use_block` 开窗并等 `windowId > 0`。在 `try/finally` 内：逐次用 `body.window.click` 精确摆料（**不调 Mineflayer `bot.craft**`，完全由 TS 按槽位协议点击；普通槽位 1 tick 后继续，结果槽等 `WorldStore.window` 更新，支持大批量一次放多组再 `shift_left` 取输出槽 0）→ `finally` 用内部有限 `return_cursor` 归位并 `body.window.close`。
* 阶段 4 (`verify`)：权威背包增量校验，部分合成报 `ambiguous` 绝不报 `pass`；结果带选中配方身份。

7. **`act.work.smelt_load` & `act.work.smelt_take`**（**彻底异步化，绝不阻塞死等**）
* **`act.work.smelt_load`** `{ target: Target, input?: { item, count }, fuel?: { item, count }, watch?: false | { id?: string, policy?: 'notify' | 'preempt' }, mode?: 'add' | 'ensure_at_least', report = 'detail' }`：
* `act.nav.goto(range: 3.5)` → `body.hand.use_block` 开炉 → 读权威 `obs.inspect({ target: { kind: 'open_window' } })` **看清炉内现状**（已有原料/燃料/成品及 `litTime`）。三种已存在的炉型 `minecraft:furnace`、`minecraft:blast_furnace`、`minecraft:smoker` 都支持；类型由实际打开窗口决定。
* **智能处理存量与冲突**：若炉内已有不同原料且未空，拒绝盲放并返回现状；若已有同种原料，按显式 `mode`（`add` 追加，`ensure_at_least` 保证至少）只补缺口。
* 用 `body.window.click` 放入精确数量的 `input`（`section='input'`）与 `fuel`（`section='fuel'`）→ `try/finally` 关窗。
* watch 缺省使用会话 smeltWatch 默认值（默认 notify）；false 禁止注册，指定对象可覆盖 ID 与通知/抢占策略。仅需要监控时：按服务端 `RecipeEntry.cookingTicks` 与待烧数量 `N` 算理论完成 tick（`now + N * cookingTicks`），通过 `watch.add` 注册 timer 或炉火熄灭的复合监视器。predicate 按初始确定状态武装，初始 dark 不触发，lit→Unknown→dark 保留边沿，timer 独立到期；监控成功注册才返回 watch ID，注册失败必须报告，已完成装料仍附在结果中。不得把普通炉写死为 200 tick，也不得把高炉/烟熏炉写死为 100；所有耗时以权威配方为准。
* **立即返回并释放身体**！若燃料只够烧 1.5 个却放了 4 个铁，`LevelChunkSetBlockMixin` 推送 `lit: true -> false`，Watcher 按该窗口/目标的事件触发通知 `"furnace went dark early (fuel exhausted)"`。监控是可选响应，不改变动作完成边界。
* **`act.work.smelt_take`** `{ target: Target, takeOutput = true, takeInput = false, takeFuel = false, report = 'detail' }`：接近 → 开炉 → `body.window.click(outputSlot, 'shift_left')` → 关窗 → 返回精确取出的物品与炉内剩余状态。

8. **`act.inv.transfer`** `{ target: Target, items: Array<{ item, count?, metaFilter? }>, direction: 'deposit' | 'withdraw', report }`（支持按耐久/附魔过滤，如"只取满耐久钻镐"）；每次确认后重算目的槽并保留已确认部分，超时视为未知，返回 `ambiguous` 与已确认部分。

9. **`act.work.strip`** `{ target: Target, autoApproach?: boolean, allowModifyApproach?: boolean }`：用当前服务器实际 `minecraft:axes` 标签换工具，严格 LOS，要求同一 checkpoint 内目标格精确事件、actor 归因与本机确认同时成立。可达性归 `act__work`，不另开工具。

10. **`act.farm.till`** `{ target: Target }`：接近 → 按实际 hoes 标签装备 → use_block → 权威确认目标变为 farmland；已是 farmland 返回 no_op。**`act.farm.harvest`** `{ target: Target }`：确认目标可收割/成熟后复用 act.block.mine，破坏与拾取分离；不照搬锄地的 use_block 路径。

11. **`act.farm.plant`** `{ target: Target, seed: string, face?: Face, expectBlock?: BlockSpec, report = 'detail' }`
* target 是已观测支撑格，face 默认 up；作物目标格为 pos + faceDelta(face)。expectBlock 匹配的是种下后的作物目标格，不是支撑格。副作用前确认目标格空气、支撑事实与可用种子，交互后以本次权威结果确认；不宣称只靠破块能力可以预测所有种植规则。
* 使用同一 `StateDiffEngine` checkpoint：必须同时满足作物目标格的完整、新鲜、本机归因目标变化，按所观测游戏模式检查消耗，且没有失鲜/epoch/维度证据缺口；正常的播种消耗本身不算版本失效；任意外因造成的“非空气 + 库存减少”不得报 pass。
* 消耗规则读取 SelfState.gameMode，不能从未消耗倒推创造模式。生存模式确认一次播种的种子消耗与本机目标变化，创造模式不要求消耗但仍需同一 checkpoint 的完整、新鲜、本机归因和期望状态证据；adventure/spectator 或特殊交互无法确认时返回证据不足，不自报 pass。expectBlock 缺省时，目标当前状态仍必须与本次精确的本机 air→目标事件一致，并满足对应消费证据，不能只见某个非空气格就成功。

12. **`act.inv.collect`** `{ radius = 8, filter?, maxPickups = 16, report }`：从 `WorldStore.entities` 过滤掉落物（含物品名与数量）；对每个掉落物先做短预算 `body.motion.walk`（近处 ≤2.5 格允许轻量 `body.motion.steer` 靠近）；**不可达的掉落物立刻跳过并列入 `data.unreachableDrops**`，绝不卡死。

13. **`act.work.enchant`** / **`act.work.anvil`** / **`act.work.trade`**：全部用 `body.hand.use_block/use_entity` + `body.window.click/button/rename/trade` + `body.window.close` 组合；因为服务端 Mod 已暴露附魔/耐久/改名元数据，**全部升级为真正可权威验证的 `state_effect` 动作**。正式签名分别为：
  * enchant `{target: Target, item?: string, lapis?: string, option?: number, report?}`。
  * anvil `{target: Target, item?: string, material?: string, name?: string, count?: number, report?}`。
  * trade `{target?: Target, entityId?: number, index: number, report?}`，target 与 entityId 必须二选一，解析为已观测实体后接近。不是新增别名；统一校验须保留当前真实参数。
  * 同一窗口中等待本操作对应的附魔/命名/交易成本与产物证据，按实际库存变化确认；任何中断与清理继续经同一 lease/barrier，不能为新参数重造一套点击流程。

14. **危险与风险**：`HazardRegistry` 只登记危险源；是否接受风险由效果/装备等观测与显式策略裁决。任何动作都不得用“动作名属于安全类”绕过 LOS、碰撞、窗口身份或事件归因。

---


## 8. L3 声明式组合引擎与知识库 (`@mc-agent/flow` & `@mc-agent/knowledge`)

### 8.1 `FlowEvaluator` 与 `StaticValidator`

* **静态校验（零执行）**：在 `flow.validate` 与 `flow.define` 时检查：所有 `action` 是否存在于 L1/L2/已激活 L3、所有 `loop` 是否声明 `maxIters`、变量引用作用域合法性、禁止无界递归（最大嵌套深度 8）、`basis` 只接受四向、声明 `onFail:'recover'` 时必须给 `recover`、`for_each.maxRetries` ≤ 3、`params` 必须是 `ParamSchema` 闭集且能被 `paramSchemaToJsonSchema` 无损展开、`extraInvariants` 求值结果必须是 `GuardSpec[]`；`session` 规则的 `rearm` 可额外引用 previous/current RuleSample；注册时按原 Expr 规则绑定其他词法变量，未绑定变量静态拒绝。Session 响应引用的 Flow 必须 active 且有界；注册、预设加载及相关动作库变更通过装配层同一依赖校验，失效时拒绝操作或报告不可执行，不在 kernel 回退到硬编码动作。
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

**总预算**：一次 `flow.run`（命名或内联）默认只有 `maxSteps: 1000`。总 `maxTicks`、`maxWallMs` 各自仅在调用方、程序或会话显式设置时生效；未设总 tick 不向 L1/L2 注入父 tick 预算，单步预算不受影响。反射和清理保留自己的显式预算。超过生效的总预算返回 `controlStatus:'interrupted'`、`reason:'budget_exceeded'` 与已执行轨迹。实际生效预算统一为：

`effective = min(单次显式值 ?? 程序显式值 ?? 会话值, 后端硬上限)`（步骤维度另有缺省值）。

`ResidentConfig.flowHardLimit` 默认 `10000` 步 / `24000` tick / `600000` ms；硬上限钳制已启用的维度，不会启用原本缺省的维度。`flow__run.idleTimeoutMs` 是独立的无进展看门狗（默认 `120000`，允许 `1..600000` ms），超时受控停机并返回 `stalled` 与轨迹。Bridge 只用对应请求 ID 的有效进展帧刷新自己的看门狗（阈值额外加 `10000` ms）。

* **中断边界**：for_each 的 continue/retry 与 try.catch 只能处理普通单项失败，guard/budget/watch/stale/cancel 及失鲜等任务中断必须向外传播；finally/onTrip 保留原原因，按已有独立清理 signal 与预算执行。

* **Report 折叠**：`flow.run` 同样接受 `report?: 'detail' | 'compact'`。`compact` 模式下，大循环（如放 64 个方块）成功的迭代折叠为统计摘要，失败的那一次迭代自动展开完整 `detail` 轨迹。

### 8.2 预置模范 L3 动作库（声明式 JSON/YAML，同时作为项目内置标准范例）

以下八条是任务范例。会话预设另外提供 lib.std.reflex_survival 这一可替换微反射 Flow：由会话规则停机并通知，有盾时短时举盾，不移动玩家，明确绑定反射预算；不另写一种动作计划格式。它与其他内置 Flow 一起在安装 Session 规则前进入 ActionLibrary/FlowEvaluator，引用校验失败则不开放具身请求；不会增加 MCP 工具名。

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
                args: { target: { kind: 'cell', pos: { var: cell.pos } }, block: { var: cell.spec }, autoApproach: true, replaceExisting: true, sneak: true, selfOverlap: 'retreat' }
                report: compact
              - op: assert
                predicate: { query: { kind: match_block, pos: { var: cell.pos }, expect: { var: cell.spec } } }
                retries: 1
                onFail: abort

```


2. **`lib.std.mine_cluster`**：`guard(无相邻岩浆 & 无近身敌对 & 血量>=8)` + `for_each(object_cells(handle))` → `act.block.mine(breakThrough: true)` → `act.inv.collect`。
3. **`lib.std.staircase_down`**：见下例，下行 1×3 楼梯隧道。
4. **`lib.std.farm_cycle`**：遍历耕地区域 → 成熟作物（`age == 7`）收割 + 拾取 → 补耕地（`act.farm.till`）+ 补种（`act.farm.plant`）。
5. **`lib.std.wood_strip`**：`for_each(object_cells(logHandle))` → `act.work.strip(target)`；复用其标签选斧、接近、LOS 与 checkpoint 后置确认，不在 Flow 再实现一遍去皮。
6. **`lib.std.smelt_pipeline`**：对多台熔炉列表均匀分摊原料与燃料，依次调 `act.work.smelt_load` 并按权威 `cookingTicks` 挂异步 Watcher；支持普通炉、高炉、烟熏炉，不写死单一炉型耗时。
7. **`lib.std.parkour_jump`**：`body.motion.aim` → `body.motion.steer({ forward: true, sprint: true }, until: edge)` → `body.motion.steer({ forward: true, sprint: true, jump: true }, until: on_ground)` → 断言落点。
8. **`lib.std.combat_melee`**：`guard(hp >= 6)` + `loop(until: !entity_alive)` → `body.motion.walk(range: 2.8)` → 等待 `attack_cooldown >= 0.92` → 可选跳劈（`body.motion.steer(jump)`）→ `body.hand.attack`。

**`lib.std.staircase_down`** 是"不透视表面壳 + 禁穿墙 LOS + Guard 实时抢占"的黄金用例。以下行 1×3 楼梯隧道为例（每步向前 1 格、向下 1 格，留 3 格净高防止磕头），它严格满足不透视与禁穿墙：

默认要求 `air_pct >= 70` 且未入水。`stopOnCave`（默认 `true`）在下一阶的前方或侧方观察到竖直相连的两格空气时安全停机；未知不计为空气。`stopOnOre` 仍默认启用，扫描当前脚格周围的 `3×4×3` 可观测区域。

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

* **`ActionLibrary`**：同时管理 Agent 自主定义/迭代的 L3 Flow 动作（`lib.agent.*`）与独立守卫模板（`lib.guard.*`），内置标准 Flow（`lib.std.*`）与内置守卫模板（`lib.guard.cliff_ahead` / `lib.guard.exposed_block` / `lib.guard.entity_near`，完全由 `any`/`every`/`exposed_blocks`/`entities` 等声明式 Expr 表达）随装配安装，不写入持久化文件。
* **即时激活与可选 `draft`**：`flow__lib` 的 `define` 经静态校验通过后默认**立即激活**（`DEFAULT_THRESHOLDS` 不设 `minUses=3` 预审门槛，仅当显式传入 `draft: true` 时留在草稿态供 `flow.test`/`flow.promote` 验证）。运行期间仍保留版本历史、`stats` 统计与连续 2 次失败/回归自动置 `rollbackRequired` 及 `rollback` / `retire` 回退机制。
* **`SkillLibrary`**：纯文本方法论/踩坑笔记（`skill.write / list / read`），按需检索注入，不进工具表。

---

## 9. 常驻进程、MCP 桥接与工具面 (`apps/agent` & `@mc-agent/interfaces-mcp`)

### 9.1 固定 15 工具与内部七根

对外 MCP 面固定为 15 个名称，不随 L3 版本生命周期、重连或配置重载增删：

| MCP 名称 | 内部职责/路由 | 参数形态 |
| --- | --- | --- |
| `obs__look` | `obs.look` | 直接 `LookParams` |
| `obs__query` | `obs.inventory` / `obs.inspect` / `obs.raycast` / `obs.recipes` / `obs.memory` | `{ op, args, report? }` |
| `act__nav` | 单动作 `act.nav.goto` | 直接使用 act.nav.goto 参数 |
| `act__block` | `act.block.mine` / `act.block.place` | `{ op, args, report? }` |
| `act__inv` | `act.inv.equip` / `act.inv.distribute` / `act.inv.collect` / `act.inv.transfer` | `{ op, args, report? }` |
| `act__work` | `act.work.craft` / `smelt_load` / `smelt_take` / `enchant` / `anvil` / `trade` / `strip` | `{ op, args, report? }` |
| `act__farm` | `act.farm.till` / `plant` / `harvest` | `{ op, args, report? }` |
| `body__motion` | `body.motion.aim` / `steer` / `walk` / `track` / `stop` | `{ op, args, report? }` |
| `body__hand` | `body.hand.select` / `mine` / `use_block` / `use_entity` / `attack` / `hold` | `{ op, args, report? }` |
| `body__window` | `body.window.click` / `button` / `rename` / `trade` / `close` | `{ op, args, report? }` |
| `body__session` | `body.session.state` / `join` / `leave` / `respawn` / `chat` / `command` | `{ op, args, report? }` |
| `watch` | `watch.add` / `remove` / `list` / `await` | `{ op, args, report? }` |
| `flow__run` | 命名或内联 Flow 执行 | `{ name?, program?, params?, guards?, report?, budget?, idleTimeoutMs? }` |
| `flow__lib` | `flow.define` / `validate` / `list` / `inspect` / `test` / `promote` / `rollback` / `retire`（同时覆盖 `lib.agent.*` 与 `lib.guard.*`） | `{ op, args, report? }` |
| `skill` | `skill.write` / `list` / `read`，以及内置只读 `flow-ir-spec` | `{ op, args, report? }` |

* 内部代码、Flow IR、日志继续使用点号与七根职责；MCP 桥只按上表固定路由翻译，不再把任意内部点号自动映射为公开工具，也不保留旧 68 个别名。
* op 是表中内部操作的最后一段（如 mine、use_block），由固定映射解析，不接受任意 method 字符串拼接。`act.work.strip` 的可达性归入 `act__work`；跳跃垫高走命名 Flow，不增加专用 op。`return_cursor` 只是内部有限清理原语，不暴露普通调用入口。
* `flow__lib` 的 `promote` / `rollback` / `retire` 只改变可执行集合与 `inspect` 结果，不改变 MCP 工具列表、Schema、排序，也不发 `tools/list_changed`。
* 不新增 `compact|full` 兼容开关；现有 `report: 'detail' | 'compact'` 只是结果折叠字段，不是 MCP 工具面模式。

### 9.2 Flow 生命周期与执行记账

* `flow__run` 的 `name` 与 `program` 互斥：命名执行只使用存档版本；内联执行只执行本次提交的 IR，不写入版本证据。双方均可附带顶层 `guards?: GuardInput[]` 挂载作用域守卫。
* 顶层 `idleTimeoutMs`（1..600000，默认 120000）限制无有效进展的连续挂钟时间，与 `FlowBudget` 总预算独立。步骤完成、等待推进和归属于当前 L1 动作的进展刷新该时限；其他请求和无关观测不刷新。Resident 经 `BodyLease` 停机，返回 `stalled`、已有进度及 trace；Bridge 只按请求 ID 接收进展帧并保留传输兜底，不自动重放断线的动作请求。
* 外部命名 flow__run 与 flow.test 经同一 runRecorded 记账；每次外部执行一次计数，准确落在实际版本上。内部 Flow 调用命名子流不另造公开 lib 工具，也不把同一次执行重复计数。inline Flow 不因带有 name 或引用动作库就污染存档证据。
* `flow.test` 只接受存档的 `name`/`version`，不混入 inline program；测试结果可作为保留证据。
* `define` 经 `StaticValidator` 校验后默认直接激活（显式 `draft: true` 可先置为草稿经 `flow.test`/`flow.promote` 激活）；只有 active 进入普通可执行集合（含 `GuardRef` 解析）。生命周期只改变 `flow__lib` 的结果与 `inspect` 内容，不改变 15 个工具名称。
* 动作库历史只保留 `define` / `activate` / `rollback` / `retire` 等版本生命周期事件；逐次执行证据由既有 `stats` 与有界 `recent` 维护，不另建日志、存储或轮转层。

### 9.3 `ResidentRuntime` 实例装配（零全局变量）

`ResidentRuntime` 继续作为唯一装配入口，复用现有 `KernelRuntime`，不另建一套 BodyLease、Guard、Reflex 或 ActionLibrary。EventBus/WorldStore 在 world，RuleRuntime 在 kernel，Flow 执行器从装配层注入 kernel；禁止反向依赖。

```ts
export interface ResidentConfig {
  username: string;
  actionsPath: string;
  skillsPath: string;
  autoJoin?: boolean;                 // Mineflayer 默认接管入服；ClientMod 为 false
  shellRadius?: number;
  shellHalfHeight?: number;
  freshnessMs?: number;
  survivalRules: SurvivalRuleConfig[]; // 配置加载时注入完整默认预设，显式 [] 表示不预装
  projection?: ProjectionConfig;
  walk?: WalkProfile;
  actionBudget?: ActionBudget;
  thinkTimeoutMs?: number;
  maxNodes?: number;
  bridgeBlocks?: TagSelector;
  smeltWatch?: false | { policy: 'notify' | 'preempt' }; // 缺省 notify
  flowDefaultBudget?: FlowBudget;
  flowHardLimit?: FlowBudget;
  reflexHardLimit?: FlowBudget;       // 缺省 maxSteps=8/maxTicks=20/maxWallMs=1500；本节唯一定义
}
```

* **装配**：建立 WorldPort/BodyPort、EventBus、WorldStore、一个 KernelRuntime、统一操作目录/调用入口、FlowEvaluator、ActionLibrary/SkillLibrary，最后注入 ReflexExecutor 并生成固定 MCP 路由。所有调用点共享这些实例，复用既有差分与持久化机制；参数契约在 schema，handler 在所属层，桥只传输/翻译，不负责 ReportFormatter。
* **启动**：固定工具表可先服务 list；具身调用在就绪前返回 insufficient_evidence。Mineflayer 先按 session.state 决定是否 join，再 bootstrap；ClientMod 不自动入服。默认 Session 规则与共享订阅在开放具身动作前完成安装，对首次新鲜快照先求值，再接续实时流；初始危险不因“规则安装晚于第一帧”遗漏。后续 bootstrap/resync、缓冲交接和再次失鲜继续沿已有 WorldStore 生命周期处理。
* **默认来源**：配置加载层把 schema 中的移动/预算默认值和一份可编辑会话预设交给上述实例；内核、L2、驱动不各自复制一份默认名单。FlowProgram 自带预算是该程序的声明默认值，调用显式值按字段覆盖，再受会话硬上限约束。会话策略重载复用同一注册表，不重建世界状态或 MCP 列表。
* **停止**：先禁止新的普通请求并停用规则响应，再经 KernelRuntime 的同一个 BodyLease.stop 确认身体停止；无 holder 时也要向驱动停机。随后释放 EventBus、WorldStore、规则订阅/等待者及会话。停止失败如实报告，不吞异常假装成功，不在装配层直接调用 BodyPort.motion.stop，不把永久禁用规则带入下一次独立实例。

### 9.4 MCP 参数、校验与验收门

* **唯一请求封装**：多路工具使用 `{ op, args, report? }`；`obs__look` 与单动作 `act__nav` 直接使用其参数；`flow__run` 使用 `{ name?, program?, params?, report?, budget? }`，`name` 与 `program` 必须二选一。`obs__look` 与 `act__nav` 的 `report`（如有）也在请求顶层，不混入业务字段。report 由外层单独解析，args.report 一律拒绝；只对 L2/Flow 有折叠意义，L1/观测仍返回原生 ActionResult，不在桥重新裁剪。op 必填；无参操作的 args 可省略，按空对象校验。
* **Schema 与校验单一来源**：操作定义/类型契约是静态校验、运行时精确参数校验、MCP 紧凑签名与内部调用的共同来源。外部 MCP `inputSchema` 可以轻量，但不等于取消校验；操作目录引用 schema 契约并绑定现有 handler；外部路由和内部调用通过同一运行时校验，不把桥和 L1/L2 各写成一份校验器。无效 `op`、漏字段、额外字段、错类型都必须在任何驱动副作用之前返回带 HUD 的原生回执，并给出仅该 `op` 的准确签名。
* **动态 Flow 参数**：仍通过 schema 的既有 ParamSchema 入口展开与校验，结果供 inspect 与运行时使用，不展开为新的公开工具 Schema。
* **长文档**：由本规范冻结契约维护的一份完整 IR/Expr/Target 文档，通过内置只读 `flow-ir-spec` 技能提供，按需读取；不维护 Skill 与 MCP Resource 两份重复正文。普通 `skill.write` 不得覆盖内置规范。
* **短描述**：每个工具 description ≤320 字符，按实际定义裁写；示例必须核对真实字段。`act__work` 的 trade 示例为：
```json
{ "op": "trade", "args": { "target": { "kind": "entity", "id": 42 }, "index": 0 } }
```
trade 保留既有 target / entityId 两种输入，必须二选一并绑定已观测实体；index 必填，不能只传 index 后自动猜一个村民。完整签名必须包含 smelt_load 的 mode/watch 等字段；短示例可省略可选项，不得把示例误当完整参数表。
* **验收门**：
1. `tools/list` 恰好包含上表 15 个名称与固定路由；使用 `Buffer.byteLength(JSON.stringify({tools}), 'utf8')` 对完整 tools/list 结果（包含名称、title、描述、Schema 和其他公开元数据） 测得 UTF-8 序列化字节数 ≤12000，不是 JS 字符串长度或 token 估计；每条 description ≤320 字符。
2. `flow__lib` 的 define/test/promote/rollback/retire 前后以及 MCP 重连前后，工具名称、Schema、排序、描述内容保持一致；生命周期变化不发工具变更通知。
3. 无效 `op`、漏字段、额外字段、错类型均零驱动调用、零副作用，返回带 HUD 的精确提示与仅该 op 的签名；正确调用走同一内部 handler/L1/L2 链。
4. 内联 `flow__run` 不污染版本证据；外部命名 `flow__run`、`flow.test` 每次执行一次计数，落在准确版本。
5. 本规范只声称降低上下文、搜索与客户端缓存变更风险；不保证 15 个工具永不被 Tool Search 选中、不保证固定 3–5 秒延迟、不保证 0ms 校验，也不保证所有客户端缓存完全不受影响。
6. 静态工具文档可列短常用签名；完整参数由单一契约与 `flow-ir-spec` 按需提供。

---

## 10. Clean-Slate 重构落地顺序与验收门

### 10.1 落地阶段

按依赖严格自底向上重做，每个阶段都有硬验收，绝不留死代码和临时胶水。当前 267 项离线测试通过只证明旧实现的离线事实，不构成本修订已完成的证据。Phase 1–3 描述依赖层及既有验收，不要求将已完成的 S8–S14 从头重做；本轮修订只按 Phase 4A→4B→4C 迁移受影响调用链，每批替换并删除失去调用方的旧实现。

1. **Phase 1 — 契约与服务端 Mod 升级（依赖层说明）**
* 实现 `@mc-agent/schema` 与 `@mc-agent/foundation`，含补齐后的 `Expr` 算子（`%`、`basis`、`vec_scale`、`grid2d_expand`）与 `QuerySpec` 查询（`crosshair`、`entities`、`block_prop` 及扩充的 `self` 字段），并按 §3.6 冻结全部契约类型（`WorldPort`/`WorldSnapshot`/`Target`/`WatchSpec`/`LookParams`/`FailureReason`/`ToolCapabilityFact`）。
* 升级 `mods/mcagent/src/main`：补齐 `BlockState`、物品/实体/已开窗口元数据、`/raycast`、`/recipes`、`/tool_eval`、`LevelChunkSetBlockMixin` + `/stream` SSE，修复 `BlockItemPlaceMixin` 并发隐患；`EventLog` 加 `dimension` 与同 tick 合并；每 tick 对比 `inventory`/`containerMenu` 产出 `inventory_changed`/`window_changed`；熔炉 `ContainerData` accessor；`/raycast` 用 `ClipContext`。
* 同步迁移存量资产：`.mc-agent/actions.json`、`prompts/mc-agent-system.md` 与契约测试。旧工具名与旧数据格式不加兼容层。
* 验收：单测验证 SSE 实时推送熔炉 `lit: true -> false`、半砖 `BlockState`，以及 `/tool_eval` 对已观测目标/玩家实际槽位的版本绑定与 Unknown。

2. **Phase 2 — 世界引擎、内核与双薄驱动（依赖层说明）**
* 实现 `@mc-agent/world`（活 `SurfaceShell`、`StateDiffEngine`、`ObservationProjector`、`ToolCapabilityCache`）与 `@mc-agent/kernel`（`BodyLease`、`RuleRuntime`、`SessionRuleEngine`、`GuardEngine`、`IdleReflex`、`ReflexExecutor` 注入点、`ProgressWatchdog`、`WatcherManager`、L1 原语）。
* 重写精简 `MineflayerBodyAdapter` 与 `mods/mcagent/src/client`（TCP JSON-Lines + 删光 `ProductionTasks`/`ClientReads`）；双端共用 `WalkProfile`。
* 验收：运行 `tests/conformance/` 全部一致性用例，**双后端全绿**（禁穿墙、1-tick 抢占、精准半砖、精准槽位点击、`allowWater` 仅放行水、`maxDrop`/`allowSprint` 一致）。

3. **Phase 3 — L2 白盒标准库与 L3 Flow IR（依赖层说明）**
* 实现 `@mc-agent/stdlib`（含 `GlassBoxRunner` + `detail/compact` 自动升级）与 `@mc-agent/flow` + 预置 8 个模范 L3 动作。
* 验收四大专项测试：
1. **`act.inv.distribute`**：64 个石头精准分解到 36 格任意非均匀组合，服务端背包 100% 匹配且光标为空。
2. **`lib.std.blueprint3d`**：含半砖与楼梯朝向的 3D 蓝图逐格建造并断言；中途人为刷怪/放岩浆验证 Guard 实时抢占中断，清除威胁后重跑断点续建通过。
3. **异步炉**：普通炉/高炉/烟熏炉各放 4 个可烧炼物，Bot 立刻去砍树；按权威 `cookingTicks` 在预期时间收到通知，补燃料并取齐产物。
4. **`report: compact` 升级**：`act.work.craft` 成功时返回极简结果，人为挡住工作台时自动升级返回完整 `detail` 轨迹与 `failedPhase`。

4. **Phase 4A — 安全模型与 HUD（代码批次，开工前由审查方交齐验收）**
* 完成 self 的 gameMode/sneaking 权威字段及 effects 等查询读取、`RuleRuntime`、默认生存 Session 规则、`watch.add/remove/list`、边沿锁存与 `previous/current` 通用重武装、P0/P1/P2/P3 仲裁、`ReflexExecutor` 注入、`stale_intent` 与已见观测版本、HUD `observationVersion`/短 `alert.data`。
* 验收：§10.2 的场景 1–6、11、12、14；不要求实机。

5. **Phase 4B — 权威能力与动作（代码批次，开工前由审查方交齐验收）**
* 完成 `/tool_eval`、`ToolCapabilityCache`、`act.block.mine`/`act.inv.equip`/投影共用能力、`act.block.place` 新参数、`act.farm.plant` 语义、三种炉型与权威耗时、`bridgeBlocks`/`WalkProfile`/预算收口、`planRecipe` 配方身份。
* 验收：§10.2 的场景 7–9、13、15；不要求实机。

6. **Phase 4C — MCP 迁移（代码批次，开工前由审查方交齐验收）**
* 完成固定 15 工具、`flow__run`/`flow__lib` 路由、内联/命名记账、精确参数校验、`flow-ir-spec` 单一说明源、字节与描述门禁、旧 68 别名删除；评测、提示词与真实调用方在实现切换时同步迁移到 15 工具，不保留旧别名。
* 验收：§9.4 全部验收门与 §10.2 的场景 10；不要求实机。

7. **Phase 5A–5D — 开放世界升级**
* 5A：Observer 权威暴露域改为玩家眼部起算的有界连通域；快照以 `air_spans` 传输空气，连通性变化必须撤销旧证据。声音与系统组件是玩家私有短期事件，不是动作归因证据。实体状态与碰撞诊断保留权威来源。
* 5B：ClientMod 提供有界无损关键帧和实际相机参数；`obs__query` 扩展 `inspect_view` 与 `pixel_raycast`。实时射线分别返回命中（方块及可见实体）或未命中；历史帧或权威查询不可用时仅返回方向并标记原因。无头后端没有图像时显式降级。
* 5C：`skill` 扩展 `working_read`、`working_write`、`checkpoint`；`working.md` 只保存待复验线索，检查点与可选长期技能必须可崩溃恢复。宿主在长上下文中主动压缩。
* 5D：`body__motion` 扩展 `stream`，20Hz 同步采样手脚输入，支持一个待执行批次，只有 `holdTail: true` 才在批次间保持输入。观测、观察器管理和知识工具不切出 stream；离散具身操作和可能执行具身动作的 Flow 先走停机屏障。续批回执附带该批驱动回执与当时已观测的差分，不额外停机等待；退出时由动作结算入口给出完整差分。
* 各阶段独立可测、独立提交；多阶段可集中一次实机验证。始终保持固定 15 个 MCP 工具、`tools/list` ≤12000 UTF-8 字节、`OP_CATALOG` 单源校验，L1/L2 不新增玩法专用策略。

8. **Phase 5 实机复测**
* 接入 `apps/agent` 与正式 MCP，复跑 S1「从零到钻石」全链路与 benchmark 套件；在无死锁、无空转、无穿墙作弊条件下验收。实机、真实 Agent、T1/T3 与从零到钻石必须等待用户明确同意，Step 4 不自动恢复。

### 10.2 新规范关键失败场景验收

| # | 场景 | 预期回执 | 后续驱动 |
| --- | --- | --- | --- |
| 1 | 初始即低血/身处岩浆 | Session 规则首次新鲜 true 消费一次；忙碌按响应中断，空闲按响应执行受控 P0 反射；不得因无先前 `false` 而漏触发 | 反射完成后 HUD 带新版本；允许下一条恢复动作，但仍受规则与物理约束 |
| 2 | 同一危险持续存在、忙碌转空闲 | 规则锁存不重复消费；不每 20 tick 反射；只有一次 P0/P1 响应 | 不因空闲重新触发；显式 remove/add 或通用 rearm 后才可有新边沿 |
| 3 | 低血后又受新伤害 | `rearm` 由两份新鲜 RuleSample 比较 hp，只在该 self_tick 批次触发一次；无 `sys.low_hp` 专用分支 | 新反射回执后可继续；不得把每 tick 状态当作新事件 |
| 4 | 观测流失效后恢复、再次失效 | 新鲜度不变量先阻断普通动作；`stream_reset` 全量重同步；恢复前不得用旧版本发包 | 重同步并更新已见版本后允许；再次失效仍阻断 |
| 5 | Scoped guard 触发与 `onTrip` | 先关闭自身 scope，再执行有界应急；其他 scope、观测与物理约束保持；回执 `interrupted/guard_tripped` | `onTrip` 完成后按状态机恢复；不得持有自身 guard 继续长任务 |
| 6 | P0 停机 stop barrier 失败 | 停机 Promise 拒绝，上层回执保留原中断及停机失败证据，附 HUD；不得误报成功释放 | 不放行新 P3；等待同一 barrier 的重试停机确认，不另建 lease 绕过 |
| 7 | `/tool_eval` 目标或库存版本失效 | Unknown/`insufficient_evidence`，不自动选工具、不把旧能力写给新目标 | 重新读取并核验候选后才允许自动选工具；普通食物/护甲装备不受破块能力门禁影响 |
| 8 | 种植时外因使目标格变非空气且库存减少 | 不得 `pass`；必须有同一 checkpoint 的完整、新鲜、本机归因目标变化与消耗证据，否则 `ambiguous`/`unobservable` | 允许重新读取并重试；不得把外因算作成功 |
| 9 | 双端移动约束/预算越界 | 双端均拒绝挖穿、放置、跑酷、开门；`allowWater` 只放行水；预算先按 effective 截断，实际达到有效时限才报 budget_exceeded；参数超上限本身不代表动作已耗尽预算 | 可重规划；不得越过后端硬上限 |
| 10 | 15 工具列表与字节门禁 | 15 个固定名称、路由、排序、描述在生命周期与重连前后稳定；UTF-8 字节 ≤12000、每条描述 ≤320；无 `tools/list_changed` | 无需重新发现工具；版本变化只影响 `flow__lib` 结果与可执行集合 |
| 11 | 规则事件重武装与竞态 | 脱险再进入可再触发；Unknown/失鲜不构造新伤害；同一批次多规则仅一个身体响应；原子 idle 申请失败走 whenBusy | 不以 P0 抢占新动作来补做反射；普通规则变更不影响物理不变量 |
| 12 | 启动、退出与动作边界 | Mineflayer 先 join 后 snapshot；初始规则先求值再开放具身请求；until/watchdog 只停本步；退出也经 lease 确认停机 | 正常 until 后下一步可执行；外层被撤销、stop 拒绝时零后续副作用 |
| 13 | 工具和配方选择 | 能力批量取得含空手，缓存不在 Expr/HUD 逐格拉取；食物装备无破块查询；显式配方索引不因过滤重排，偏好不超用库存 | 过期能力/无效配方拒绝，实际选中与确认结果一致 |
| 14 | HUD 数据与预算 | 短 alert.data 在预算内保留，超预算仅裁输出副本且标省略；源记录不变，半径配置与干预票据生效 | 不丢失原记录，也不借扩半径读取未知事实 |
| 15 | 放置/种植语义 | 默认潜行不按容器名分支；expectBlock 匹配种下后的目标；游戏模式来自权威 self | 碰撞、窗号、LOS、归因失败不误报成功；不会把正常消费本身当版本失效 |
