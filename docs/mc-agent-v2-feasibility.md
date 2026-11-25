# mc-agent v2 规范可行性评估（只读代码）

评估对象：`docs/mc-agent-v2-spec.md`（1–10 章）。
评估方式：只读仓库与已安装依赖源码，逐条核对规范断言与可用 API。未启动服务端、客户端与 MCP 进程，未运行构建与测试。
判定只有三档：**成立**（按规范可实现，无需改规范语义）、**需修正**（可实现，但规范句子必须改或必须补一个明确定义）、**不可行**（现有或可得 API 无法支持，按规范原文无法实现）。

## 0. 结论

架构本身可落地：分层方向（schema → world → kernel → stdlib/flow → mcp）与仓库现有分层同构，只差重命名与补齐；Flow IR、证据判定、三值逻辑、动作库门禁这些核心设计在仓库里已有可用实现，不是从零发明。

95 条逐项判定：**成立 72、需修正 21、不可行 2**（第二轮核对后，§1.1-7 由成立改为需修正）。两条不可行都落在接口实现细节上，不推翻分层，但必须改规范的写法：

- 不可行 2 项：`body.window.drag` / `double_click` / `swap_offhand` 走 `bot.clickWindow` 公开 API（`prismarine-windows` 断言拒绝且两处方法未实现）；`window.click` 无条件"等待服务端槽位同步确认"（部分点击服务端不回应）。
- 需修正里最重的一条是设计冲突：`ActionResult` 丢掉 `evidence`/`attribution`，而仓库的判断依据与测试都建立在这两项上。
- 其余 20 条集中在服务端事件维度、SSE 背压、熔炉窗口字段、`/raycast` 签名、`basis()` 约定、10Hz 与 `<100ms` 的口径、目录树与现布局不符。

§3 把这些收敛成 11 条可直接改的句子（S1–S11），§4 给出 2 条不可行的替代表达，§5 列出 5 条不阻塞但会影响验收的性能风险。

规模不是否决项：当前 TS 9202 行、Java 4023 行，目标结构需要的净增量约 4000–6000 行。

## 1. 基线（代码事实）

| 项 | 事实 | 证据 |
| --- | --- | --- |
| 运行时 | Node ≥24，TS 7，pnpm workspace | `package.json:13-27`、`pnpm-workspace.yaml:1-5` |
| TS 包 | `contracts / execution / tasks / world / knowledge / foundation / interfaces/mcp / adapters/{mineflayer,client-mod,telemetry}` | `packages/`、`pnpm-workspace.yaml` |
| 入口 | `apps/agent`：resident 持有 body，bridge 转 MCP；动态工具 + `tools/list_changed` | `apps/agent/src/resident.ts:48-70,96-122` |
| MC 端 | Fabric 单 Mod 双 source set，MC 1.20.1，Loom 1.18.2，Java 17 | `mods/mcagent/gradle.properties:7-9`、`build.gradle:8-20,36,41` |
| 服务端观测 | 4 个端点（health/snapshot/events/tags），HTTP 8765 | `mods/mcagent/src/main/java/com/mcagent/observer/HttpApi.java:63,83-86` |
| 客户端控制 | HTTP 8766，单槽任务调度器 | `ControlHttp.java:35,240-248`、`ControlDispatcher.java:24-42` |
| 观测方式 | 拉模型：2s 拉 /events，30s 全量重扫 | `apps/agent/src/context.ts:37-76` |
| 依赖 | mineflayer 4.39.0、mineflayer-pathfinder 2.4.5、prismarine-windows 2.10.0 | 各包 `package.json`、`node_modules/.pnpm/prismarine-windows@2.10.0` |
| 存量 L3 | `.mc-agent/actions.json` 2 个动作，引用 `collect`/`set_block` | `.mc-agent/actions.json` |

关键现状与规范的前提差异：

1. `SurfaceShell` 已实现维护逻辑，但**全仓没有任何读者**（`grep -rn "ctx.shell"` 为空，`shell.` 仅出现在 `context.ts:48-55` 的维护定时器里）。规范 §5.1 说的"nav、obs.look、GuardEngine 全部直接读取内存中的 SurfaceShell"是目标，不是现状。
2. 每次 block 事件补壳都要再发一次 HTTP（`packages/world/src/shell.ts:51-63`），不是内存内就地更新。
3. 守卫只在动作**返回之后**才停机：`reflex.monitor` 的回调只写一个标志（`packages/execution/src/reflex.ts:89-112`），`guard.ts:90-100` 在 `action.run` 结束后才 `stopMotion()`。规范说的"立刻 abort、不等动作自然返回"确实是缺口。
4. 客户端驱动的业务逻辑确实在驱动层：`dig` 内自动换工具并拒绝流体（`packages/adapters/mineflayer/src/controlPort.ts:328-347`）、`goto` 内建挖穿与阶梯下行（同上 `:132-158,167-253`）、`craft/smelt/transfer` 直接调 mineflayer 高阶插件（`:483-501,595-640,644-676`）。

## 2. 逐条判定

### 2.1 §1 不变量

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §1.1-1 只读、只暴露表面壳 | 成立 | 服务端 `isExposed` 已按"邻接空气或流体"判定（`HttpApi.java:489-497`），且无按坐标读容器内容的端点（端点表 `HttpApi.java:83-86`、`169-172`）。 |
| §1.1-1 "服务端 Mod 绝不修改世界" | 成立 | 服务端只写内存环形缓冲（`ObserverMod.java:49-53`、`EventLog.java:51-60`）。 |
| §1.1-1 严禁透视（对 mineflayer 后端） | 需修正 | mineflayer 天然持有完整区块数据，无法在能力上禁止；只能在 L1/L2 用法与 conformance 断言上禁止。规范应写成"使用约束 + 由服务端权威断言验证"，不能写成后端能力属性。 |
| §1.1-2 删除全部客户端只读方法 | 成立 | 待删方法与调用点俱全：`ports.ts:169-177`、`ClientReads.java` 全文、`ControlHttp.java:215-227`、`tests/semantics/client-mod-adapter.test.ts:142-150`。 |
| §1.1-3 双后端退化为哑驱动 | 成立（目标） | 两个后端都已具备"发送原语"的能力：mineflayer `clickWindow/look/dig/placeBlock`；客户端 `handleInventoryMouseClick/handleInventoryButtonClick`（`PlayerActions.java:420-421`）。 |
| §1.1-4 唯一 IR、L1/L2 各一份 | 成立 | 已有 proto-IR：`packages/contracts/src/method.ts:30-93`；`packages/tasks/src/executor.ts` 是唯一的执行器。 |
| §1.1-5 不时停语义 | 需修正 | 机制可建（常驻定时器已存在，`context.ts:37-76`），但"GuardEngine 实时抢占"当前无 AbortSignal 通道，见 §6 行。 |
| §1.1-6 三值逻辑、双轴、`pass ⇒ changed` | 成立 | `packages/contracts/src/predicate.ts:7-28`、`packages/contracts/src/result.ts:5-28`；`no_op` 已用于同态目标（`actions/blocks.ts:99-101`）。 |
| §1.1-7 零模块级可变状态 | 需修正 | 大部分状态挂在 `AppContext`（`apps/agent/src/context.ts:17-28,78-101`），但 `packages/execution/src/contract/engine.ts:16-17` 有两个文件级可变变量 `let changeCursor` / `let changeBaselineReady`——`changeCursor` 正是本不变量点名要挂到实例上的游标。 |
| §1.3 目录树（`mods/mcagent/server`、`packages/schema` 等） | 需修正 | 实际是 `src/main` + `src/client` 单工程（`build.gradle:8-20`）、`packages/{contracts,execution,tasks,interfaces/mcp,adapters/telemetry}`。改名可行，但 `@mc-agent/contracts` 被 75 个文件引用，属机械迁移，规范应写成"目标名 + 迁移面"。 |

### 2.2 §2 服务端只读 Mod

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §2.1-1 `max_items` 上限 65536 | 成立 | 当前 `MAX_ITEMS_CAP=8192`（`HttpApi.java:64,247`），请求侧已按 65536/40000 索取（`perception.ts:116,206`），确实被截断。 |
| §2.1-1 "静默截断"措辞 | 需修正 | `coverage.truncated` 已被置位（`HttpApi.java:276,339`），不是静默；应改为"上限过低导致大面积截断"。 |
| §2.1-2 完整 `BlockState` 属性 | 成立 | `StateHolder.getProperties()` / `getValue(Property)`（javap `StateHolder`）、`Property.getName(T)`；水方块本身带 `level` 0–15，可识别流向与水源。 |
| §2.1-3 物品元数据 | 成立 | 1.20.1 用 NBT：`ItemStack.getDamageValue/getMaxDamage/getEnchantmentTags/hasCustomHoverName`；当前只输出 slot/item/count（`HttpApi.java:465-481`）。 |
| §2.1-3 实体元数据 | 成立 | `Entity.getDeltaMovement/getYRot/getXRot/onGround`、`LivingEntity.getHealth/getMaxHealth`、`ItemEntity.getItem`；`isBaby/isSheared/getVillagerData` 走 instanceof。 |
| §2.1-4 已开窗口全量槽位 | 成立 | `Player.containerMenu` 是 public 字段、`inventoryMenu` 是 public final（javap）；`Slot.index/getContainerSlot` 足够给出 `menu_slot`/`inv_index`。 |
| §2.1-4 熔炉 `lit_time/lit_duration/cooking_progress/cooking_total_time` | 需修正 | `AbstractFurnaceMenu` 只暴露 `getBurnProgress()/getLitProgress()/isLit()`，四个原始值是私有 `ContainerData data`（javap）。需要一个小 accessor mixin 读 `data.get(0..3)`。 |
| §2.1-4 附魔台 `costs/clues/levels` | 成立 | `EnchantmentMenu` 的 `costs/enchantClue/levelClue` 都是 `public final int[]`（javap）。 |
| §2.1-4 村民 `offers[]` | 成立 | `MerchantMenu.getOffers()` public（javap）。 |
| §2.1-5 `LevelChunkSetBlockMixin` 注入 `LevelChunk#setBlockState` | 成立 | `public BlockState setBlockState(BlockPos, BlockState, boolean)`（javap）。需两道护栏：只处理 `ServerLevel`、只在服务端线程与已加载区块记录；并按 tick 合并（见 §5 P1）。 |
| §2.1-5 修 `mcagent$before` 重入 | 成立 | 实例字段在共享 `BlockItem` 单例上，跨玩家并发会互相覆盖（`BlockItemPlaceMixin.java:26-32`）。`ThreadLocal` 或 `@At("RETURN")` 局部捕获均可。 |
| §2.2 `/stream` SSE | 成立 | `com.sun.net.httpserver` 支持 `sendResponseHeaders(200, 0)` 的 chunked 流；从 tick 事件写订阅队列即可。 |
| §2.2 SSE 线程与背压 | 需修正 | 现为固定 4 线程池（`HttpApi.java:68`），一条长连接占一个线程；慢客户端若在 tick 线程直接写会阻塞 tick。规范需明确"订阅队列 + 独立写线程 + 每连接丢弃策略"。 |
| §2.2 `/raycast` | 需修正 | 没有 `ServerLevel.clip(Block.OUTLINE, Fluid.NONE)` 这种重载；正确写法是 `new ClipContext(from, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, player)` 后调 `level.clip(ctx)`（javap `BlockGetter.clip(ClipContext)`）。 |
| §2.2 `/recipes`（含烧炼与燃料表） | 成立 | `MinecraftServer.getRecipeManager()`、`ShapedRecipe.getWidth/getHeight/getIngredients`、`Ingredient.getItems`（tag 展开）、`AbstractCookingRecipe.getCookingTime`、`AbstractFurnaceBlockEntity.getFuel()`（public static）全部可得。 |
| §2.2 `inventory_changed` / `window_changed` 帧 | 需修正 | 规范承诺这两类 SSE 帧，但 §2.1 的升级清单里没有任何产出者。需要补一条：服务端每 tick 对比玩家背包与 `containerMenu.slots` 的缓存快照，产出槽位差量。 |

### 2.3 §3 契约层

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §3.1 值类型与三值 | 成立 | 与 `contracts/src/fact.ts`、`predicate.ts` 基本一致，扩展即可。 |
| §3.2 `InvSlot 0..40` 与 `MenuSlot` 换算表 | 成立（逐项核对无误） | 窗口 0：`RESULT_SLOT=0`、`CRAFT 1..4`、`ARMOR 5..8`、`INV 9..35`、`USE_ROW 36..44`、`SHIELD=45`（javap `InventoryMenu`）；mineflayer 侧 `slots=46, inventoryStart=9, end=44, hotbarStart=36`（`prismarine-windows/index.js:45`、`lib/Window.js:5-18`）；护甲 `head:5,torso:6,legs:7,feet:8`、副手 45（mineflayer `simple_inventory.js:11-20`）。规范给的方向（feet→8…head→5）与之相符。 |
| §3.2 "`window.slots` 索引即 menuSlot" | 成立 | 同上；`getChangedSlots`/`acceptClick` 直接用同一索引（`mineflayer/lib/plugins/inventory.js:581-620`）。 |
| §3.3 `BodyPort` 四通道 | 成立 | 现 `ControlPort` 是 30+ 平铺方法（`contracts/src/ports.ts:122-178`），改四通道是纯重构。 |
| §3.3 `windowClick` 的 `ClickMode` | 不可行（原文，已按反馈改为 7 种） | `prismarine-windows` 的 `acceptClick` 断言 `mouseButton <= 8`（`lib/Window.js:25-32`），`swap_offhand` 需要的 button 40 被拒；`dragClick`/`doubleClick` 直接 `assert.ok(false,'unimplemented')`（`lib/Window.js:199-207`）。可行路径是绕开 `bot.clickWindow`，手写 `window_click` 帧（自己维护 `stateId`/`changedSlots`）。规范必须写明这一点。 |
| §3.3 `window.click` "等待服务端槽位同步确认" | 不可行（原文） | mineflayer 的 `clickWindow` 只在 inventory 的 0–4、crafting 的 0–9、merchant 的结果槽才等更新（`lib/plugins/inventory.js:476-509`），其它窗口点完即返回；且"无状态变化"的点击服务端不会回任何包，无条件等待必然超时。规范应改为"按预测槽位等待更新，或 N tick 超时视为无变化"。 |
| §3.4 `ActionResult` / `WorldDelta` | 需修正（设计冲突） | 现有返回值带 `effects/evidence/attribution/resources/timing`（`execution/src/result.ts:1-50`、`contracts/src/result.ts:1-106`），仓库定位就是 "evidence-judged actions"（`package.json:5`）。规范的新形状只有 `delta`，无法表达 `ambiguous`/`controlOnly` 的因果。建议：保留 `evidence`/`attribution`，把 `delta` 作为附加字段。 |
| §3.4 `ControlStatus` 五种 | 需修正 | 现有声明有第六种 `'uncertain'`（`contracts/src/result.ts:12-19`），全仓未产出，删除无害；但规范应显式说明"删除 `uncertain`"。 |
| §3.5 `Expr` 扩充（`%`/`basis`/`vec_scale`/`grid2d/3d_expand`） | 成立 | 现有求值器只有 `+ - * / min max`（`tasks/src/args.ts:44-59`），扩充是纯函数；`basis` 需补一条坐标约定（见 §3 S3）。 |
| §3.5 `QuerySpec` 扩充（`block_prop`/`crosshair`/`entities`/`find_slot`…） | 成立 | 现有 `SetExpr` 已有 `region/area/members/surface/inventory/container/entities`（`contracts/src/method.ts:30-51`），新增项都能由 `WorldStore` 回答；`inFovDeg` 用 `player.getViewVector(1f)` 与服务端实体坐标即可算。 |
| §3.5 `held_durability_left`/`attack_cooldown`/`feet_pos`/`facing` | 成立 | `getAttackStrengthScale(float)`、`getMaxDamage-getDamageValue`、`entity.position`、yaw 换算四个方向（javap `Player.getAttackStrengthScale`）。 |

### 2.4 §4 双后端驱动

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §4.1 删除清单 | 成立 | `ProductionTasks.java` 650 行、`ClientReads.java` 172 行、`Digger`/`WalkTask`/`Nav` 的 `allowModify`/挖穿分支、mineflayer `craft/smelt/...` 全部在位（`Nav.java:21-28`、`controlPort.ts:595-676`）。 |
| §4.2 TCP JSON-Lines + 带外 `abort` | 成立 | 单槽 + 立刻取消已存在（`ControlDispatcher.java:24-42`），按键释放已有路径（`ClientControllerMod.java:41-46`、`PlayerActions.java:189-203`）；换成 socket 只需替换 `ControlHttp` 的传输层。 |
| §4.2 "1 tick 内释放全部按键与挖掘进度" | 成立 | 取消后下一 tick 走 `releaseInput()` 分支；`stopMotion` 调 `gameMode.stopDestroyBlock()` 与 `releaseUsingItem`（`PlayerActions.java:189-203`）。 |
| §4.3-1 严格 LOS 挖单块 | 成立 | `bot.world.raycast(from, dir, maxDist)` 存在（`mineflayer/lib/plugins/ray_trace.js:64`、`blocks.js:238`）；`bot.dig(block, forceLook, digFace)` 支持指定面（`digging.js:48-75`）。 |
| §4.3-2 纯步行 Fail-Fast | 成立 | `bot.pathfinder.getPathTo(movements, goal, timeout)` 是**同步**函数，返回 `{status, path}`（`mineflayer-pathfinder/index.js:63-68`），可在 300ms 内拿到无解判定。 |
| §4.3-3 槽位点击映射 | 需修正 | 左/右/shift/丢一/丢组/双击映射正确；`swap_hotbar`（button 0..8）可用，`swap_offhand`（button 40）不可用（见 §2.3 两行），需要 raw 帧或用"两段左键"等价实现。 |
| §4.3-4 `track` 20Hz | 成立 | `bot.look(yaw, pitch, force)` 同步改 `bot.entity` 朝向（`mineflayer/lib/plugins/physics.js:331-353`），`physicsTick` 每物理 tick 触发（`physics.js:79-88`）。 |
| §4.4 C1 禁穿墙 | 成立 | 服务端 `/snapshot` + `/raycast` 可判"墙与目标块均未受损"。 |
| §4.4 C2 抢占 ≤150ms | 成立 | 直接走 `motion.stop()`，不依赖 SSE。 |
| §4.4 C3 半砖 `hitUv` | 成立 | mineflayer `_genericPlace` 支持 `half:'top'|'bottom'` 与任意 `delta`（`lib/plugins/generic_place.js:10-40`）；服务端回读 `BlockState.props.half` 可断言。 |
| §4.4 C5 槽位精度 | 需修正 | 断言本身成立，但依赖 §2.3 的"确认语义"改写；另需注意热键槽点击在挖掘后会被 mineflayer 人为延迟 500ms（`inventory.js:572-580`）。 |
| §4.2 Java 侧压到 ~600 行 / 5 个类 | 需修正 | 现 `PlayerActions.java` 单文件已 959 行，5 个类的划分可行，但"600 行"是在砍掉 `ProductionTasks` 与高阶任务之后才成立；`window.*`、`track`、`hold` 的新增会抵掉一部分删减。 |

### 2.5 §5 世界引擎

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §5.1 `EventBus` 订阅 SSE、断线补帧 | 成立 | 服务端 `epoch/seq/requiresReset` 已具备（`EventLog.java:29-77`、`HttpApi.java:343-386`），客户端只需按游标重连。 |
| §5.1 `WorldStore` 唯一内存源 | 成立（新增） | 目前 `World` 是无状态门面，每次查询直接打 HTTP（`world/src/index.ts:60-173`）。 |
| §5.1 `SurfaceShell` r=24/h=±16 就地更新 | 需修正 | 现有半径 10（`shell.ts:22`）、每次 patch 一条 HTTP（`:51-63`）、无任何读者（§1）。规范应把它写成"必须同时改这三件事"，否则等于把现成的死代码原样升级。 |
| §5.1 `HazardRegistry` 统一判定 | 成立 | `/tags` 已返回官方 tag 表（`HttpApi.java:388-420`），但现有 `HAZARD_TAGS` 只有 `fire/campfires`（`world/src/queries.ts:57`），岩浆等完全没覆盖（该文件注释写着"等 observer 暴露流体状态"，而 observer 并未暴露）。规范的显式清单正是补这个洞。 |
| §5.1 `fluidFlowDir` 用 `level` 梯度 | 成立 | 水方块自带 `level` 属性（0–15），同流体邻格比较即可；注意 `FluidState.getAmount()` 与 blockstate `level` 是两套刻度，规范应指定用哪一套。 |
| §5.1 `StateDiffEngine` | 成立 | 现有 `signature/diffSignatures` 已有同构能力（`execution/src/contract/signature.ts`、`tests/semantics/contract-diff.test.ts:1-40`）。 |
| §5.1 `ObservationProjector` 三档 LOD | 成立 | `voxel` 已实现（`world/src/objects.ts:143-230`），`standard` 的对象聚合/affordance 已实现（`world/src/objects.ts:26-35`、`perception.ts:64-91`），`brief` 需新增。 |
| §5.1 `stateOverrides` 稀疏属性表 | 成立（依赖 §2.1-2） | 只要服务端给出 `props`，投影端只做过滤。 |
| §5.1 `HUD ~100 tokens` | 需修正 | 仓库没有 tokenizer，只有字符数近似；规范应写成"字符预算 + 截断标记"，否则是不可验证的门槛。 |
| §5.2 四条锚点路径 | 成立 | affordance 已带最近暴露格与包围盒，但字段名是 `sample`/`bbox`（`perception.ts:64-91`）；voxel 有 `origin`（`objects.ts:143-230` 的 `ViewResult`）；`obs.raycast` 可用服务端 clip 实现。规范应给出 `sample`→`anchor` 的改名。 |
| §5.2 `basis(self.facing)` 推"正前方 2 格" | 需修正 | 需要显式定义 8 方向的 `fwd/right/up`（MC yaw：南 0、西 90、北 180、东 270；`right = fwd × up`）。规范给的是例子，没有给约定。 |

### 2.6 §6 L1 内核

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §6.1 `BodyLease` 优先级 + `AbortController` | 成立（新增） | 现 `ControlToken` 只是 FIFO 互斥（`execution/src/token.ts:1-25`），没有优先级与中断；加优先级需重写该文件，不动上层。 |
| §6.1 `GuardEngine` 实时抢占 | 需修正 | 机制可建，但当前 `ReflexShield.monitor` 只记标志（`reflex.ts:89-112`），要靠 `guard.ts:90-100` 在动作结束后停机；要真正"立刻 abort"，必须把 `AbortSignal` 一路传进 `BodyPort` 每个方法并让适配器在收到时立刻 `stop()`。规范应把这条列为对 §3.3 的强制要求。 |
| §6.1 "`<100ms` Guard 抢占" | 需修正 | SSE 10Hz + JS 调度 + 一次世界查询，理论下界已接近 100ms；C2 的 150ms 可满足，`<100ms` 不能作为保证。建议改口径为"≤150ms 或把 self_tick 提到 20Hz"。 |
| §6.1 `IdleReflex` | 成立（新增） | 常驻定时器已存在（`context.ts:37-76`）；`steer`/`hold`/倒水都是原语组合。 |
| §6.1 "陈旧意图拦截" | 成立 | 需要一个 `reflexEpoch` 计数与工具入口比对；`resident.ts:96-122` 是唯一的调用汇聚点。 |
| §6.1 `ProgressWatchdog` | 成立 | 停滞判定现有实现分散在适配器（`controlPort.ts:167-196` 的 `lastMove` + 300ms 轮询；`ControlTask` 的 `stalled()`），上移即可。 |
| §6.1 `WatcherManager`（predicate/timer/any_of） | 成立（新增） | 依赖 `self_tick` 提供 tick；`block(...).props.lit` 依赖 §2.1-2。 |
| §6.2 L1 表（body/obs/watch 命名） | 成立 | 现原子表为 `view/scan_blocks/get_self_status/raycast/...`（`execution/src/actions/*`），改名与合并可行；`obs.look` 需吸收 `view`+`scan_blocks` 两套默认值。 |

### 2.7 §7 L2 标准库

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §7.1 `GlassBoxRunner` + `formatReport` | 成立 | 现 `run_method` 已有 budget/deadline/validate（`interfaces/mcp/src/tools.ts:106-160`），`report` 是薄层。 |
| §7.2-1 `act.nav.goto`（纯步行→TS 层 A*） | 成立 | A* 已有两份参考实现（`mods/.../Nav.java` 有界 A*；mineflayer pathfinder 可做纯步行预检）；前提是 `SurfaceShell` 变成可读（§2.5）。 |
| §7.2-2 `act.inv.equip` | 成立 | 快捷栏切换已有（`controlPort.ts:448-462`）；护甲槽 5..8 映射已验证。 |
| §7.2-3 `act.inv.distribute` 36 格精确分配 | 需修正 | 依赖 §2.3 的点击确认语义改写；`window.drag` 在 mineflayer 端不可用（`Window.js:199-202`），规范已删除 drag，改为 `left` 整组 + `right` 单件。以 64 件上限计最坏 65 次点击、按 1 tick 节流约 3 秒（原先写的 150–400 次 / 10–40s 作废）。 |
| §7.2-4 `act.block.mine` | 成立 | `/raycast` + `equip` + 单块 dig 的组合；`breakThrough` 需要拆成"先挖挡路块"的循环。 |
| §7.2-5 `act.block.place` | 成立 | `_genericPlace` 的 `half`/`delta` 足以精确控制半砖与朝向；避让自身碰撞箱需要一次 `motion.steer`。 |
| §7.2-6 `act.work.craft`（TS 按槽位协议） | 成立 | `clickWindow` 对 crafting/inventory 有明确的等更新路径（`inventory.js:481-488`），正是规范要的"等服务端确认"；大批量 shift 取输出可行。 |
| §7.2-7 `act.work.smelt_load`/`smelt_take` 完全异步 | 成立 | 依赖 Watcher + `lit` 属性；`smelt` 现状是同步轮询 60s（`containers.ts:82-130`、`controlPort.ts:644-676`），可删。 |
| §7.2-8 `act.work.transfer/collect/farm/enchant/anvil/trade` | 成立 | `select_trade` 有现成帧（`mineflayer/lib/plugins/villager.js:18`）；铁砧改名的包是 `name_item`、字段 `name`（1.20.1 继承 `data/pc/1.20/protocol.json`），mineflayer 的 `anvil.js:27` 已按这个写法发送，适配器照抄即可；客户端侧对应 `ServerboundRenameItemPacket`。 |
| §7.2 "全部升级为可权威验证的 state_effect" | 成立 | 服务端可读 `enchantments/damage/custom_name`，`ItemStack` 元数据齐全。 |

### 2.8 §8 L3 与知识库

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §8.1 静态校验 | 成立 | `validateMethod` 已存在（`interfaces/mcp/src/tools.ts:145-158`），`MAX_SECONDARY_DEPTH=8` 已有（`executor.ts:52`）。 |
| §8.1 变量与三值求值（修 `evalPredicate` 读不到 vars） | 成立（缺陷属实） | `evalPredicate(ctx, pred)` 无 `vars` 形参（`tasks/src/predicate.ts:49`），谓词用 `block@x,y,z` 字符串寻址，循环变量确实无法注入。 |
| §8.1 `guard` 作用域 + `try/finally` 清理 | 成立（新增） | 现控制流只有 sequence/for_each/repeat/branch（`executor.ts:69-110`），无 try/finally；TS 层实现无阻碍。 |
| §8.2 八个内置模范流 | 成立 | 依赖 §7 的对应动作与 `Expr` 扩充。 |
| §8.2 `lib.std.blueprint3d` 断点续建 | 成立 | `match_block` + 条件化 step 的语义与现有 `set_block` 的 `no_op` 一致（`actions/blocks.ts:99-101`）。 |
| §8.2 `lib.std.staircase_down`（自上而下剥 3 格） | 成立 | 依赖 `block_prop` 与逐块 LOS 挖；这正是现有 `digStaircase` 做不到的原因（它按 `allowModify` 一次性挖，`controlPort.ts:222-253`）。 |
| §8.2 棋盘墙 `%` + `basis` | 成立（依赖 §2.5 的 `basis` 约定） | 纯表达式组合。 |
| §8.2 蝙蝠 `entities` + `track` | 成立 | `inFovDeg`/`sortBy:'angle'` 服务端可算；`track` 见 §2.4。 |
| §8.3 `ActionLibrary`/`SkillLibrary` 保留 | 成立（逐条对上） | 阈值 `minUses 3 / minPassRate 0.6 / recentWindow 5 / regressions<=repairs`（`knowledge/src/actionLibrary.ts:20-25,178-186`），连续两次失败或回归置 `rollbackRequired`（`:160-172`），状态机 `draft→active→superseded/broken/retired`（`:198-248`）。规范描述与代码一致。 |

### 2.9 §9 MCP 与装配

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| §9.1 七根命名 | 成立 | 纯改名；`interfaces/mcp/src/tools.ts` 现有 10 个工具名平铺，改造点在工具注册与 `resident.syncDynamicTools`。 |
| §9.1 `.` ↔ `__` 双向映射 | 成立 | bridge 透传名字（`apps/agent/src/bridge.ts:133-165,196-213`），加一层映射即可；`lib__std__blueprint3d` 长度 23，符合常见 MCP 名字约束。 |
| §9.2 工具面总览 | 成立 | 与 §2.7/§2.8 一一对应；动态 L3 注册机制已存在（`resident.ts:48-70`）。 |
| §9.3 `ResidentRuntime` 单类装配 | 成立（重构） | 现为 `AppContext` + `createContext`（`context.ts:17-101`），合并为类不改变依赖方向。 |

### 2.10 §10 阶段

| 条目 | 判定 | 证据与说明 |
| --- | --- | --- |
| Phase 1 契约 + 服务端 | 需修正 | 除规范列的项目，还必须加：事件带维度（§2.2 S1）、背包/窗口事件产出者（S2）、熔炉 `ContainerData` accessor（S3）。否则 Phase 2/3 的验收无法成立。 |
| Phase 2 世界 + 内核 + 双驱动 | 成立 | 依赖 §2.6 的 AbortSignal 贯穿与 §2.4 的 raw 帧。 |
| Phase 3 L2 + L3 | 成立 | 依赖 §2.7 的 distribute 口径改写。 |
| Phase 4 实机复测 | 成立 | `tests/eval/runner.mjs` 是按目标驱动真实 LLM 的通用跑分器，只换工具名即可复用；`prompts/mc-agent-system.md:6-10` 需要同步改名。 |

## 3. 必须修改的规范句子（按严重度）

| 编号 | 位置 | 原文问题 | 最小改法 |
| --- | --- | --- | --- |
| S1 | §2.2 `/events`、§5.1 `WorldStore` | 块事件无维度（`EventLog.java:17-18` 只有 x/y/z/before/after/actor），多维度下会把下界变更打进主世界壳 | 事件加 `dimension`，`WorldStore` 按维度分键 |
| S2 | §2.2 `/stream` | 承诺 `inventory_changed`/`window_changed`，但 §2.1 没有产出机制 | 增加"每 tick 对 `containerMenu` 与背包做槽位 diff"的条目 |
| S3 | §2.1-4 | 熔炉四个字段是私有 `ContainerData`，不是公开字段 | 明确需要一个 accessor mixin |
| S4 | §2.2 `/raycast` | `ServerLevel.clip(Block.OUTLINE, Fluid.NONE)` 不存在 | 改为 `new ClipContext(...)` + `level.clip(ctx)` |
| S5 | §3.3 `ClickMode`、§4.3-3 | `swap_offhand`(button 40)、`drag`(mode 5)、`double_click`(mode 6) 会被 `prismarine-windows` 拒绝或未实现 | 直接从 `ClickMode` 与 `BodyPort.window` 删掉这三项，只留 7 种原生模式；副手装备用三次左键；铁砧改名用 `name_item`/`name` |
| S6 | §3.3 `windowClick` | "等待服务端槽位同步确认"对无状态变化的点击不可能 | 改为"等预测槽位更新，超时 N tick 视为已接受" |
| S7 | §6.1 | `<100ms` 与 10Hz SSE 矛盾 | 改为 ≤150ms，或把 `self_tick` 提到 20Hz |
| S8 | §5.2、§8.2 | `basis(facing)` 与 8 方向、右手系的对应关系未定义 | 写死 yaw→fwd 表与 `right = fwd × up` |
| S9 | §5.1 HUD | "~100 tokens" 不可测 | 改为字符预算 + `omitted` 标记 |
| S10 | §1.3、§2 | 正文写 `mods/mcagent/server`，实际是 `src/main`；TS 包名与现目录不同 | Mod 目录**不能**改（`splitEnvironmentSourceSets()` 固定 `src/main`/`src/client`）；TS 包名可沿用现有目录只做内部重写，正文的目标名仅作指代 |
| S11 | §3.4 | `ActionResult` 丢 `evidence`/`attribution` | 保留这两项，`delta` 作为附加字段 |

## 4. 不可行项（按原文无法实现）

| 编号 | 条目 | 硬原因 | 可行替代 |
| --- | --- | --- | --- |
| X1 | `body.window.click(..,'swap_offhand')`、`body.window.click(..,'double_click')`、`body.window.drag(..)` 通过 `bot.clickWindow` | `prismarine-windows` `acceptClick` 断言 `mouseButton<=8`（`lib/Window.js:25-32`）；`dragClick`/`doubleClick` 是 `assert.ok(false,'unimplemented')`（`:199-207`） | 已采纳：从 `ClickMode` 与 `BodyPort.window` 删除这三项，只留 7 种原生模式；副手装备用三次左键 |
| X2 | `window.click` 无条件等待"服务端槽位同步确认" | 1.17+ 服务端用客户端预测的 `changedSlots` 更新 `remoteSlots`，预测一致时不下发 `set_slot`/`window_items`（javap `AbstractContainerMenu.remoteSlots/synchronizeSlotToRemote`）；mineflayer 只为 3 类窗口的结果槽等更新（`inventory.js:476-509`） | 普通槽位发包后最多等 1 tick；结果槽等更新或超时；权威确认一律读服务端 `window_changed`/`inventory_changed` |

## 5. 性能与规模风险（不构成阻塞，但会影响验收）

| 编号 | 风险 | 量化 | 缓解 |
| --- | --- | --- | --- |
| P1 | 48 格半径全量块变更 | `EventLog` 容量 4096（`ObserverMod.java:30`）；TNT/水流单 tick 可达数百至数千条 | 按 tick 合并同坐标取最终态；超阈值降级为"脏区块"标记 + 局部重扫 |
| P2 | 65k 方块带 `props` 的 JSON | 估 8–25 MB/次，Node 解析 200–600ms；构建期在服务端线程 | `props` 默认关闭，只在 `block_ids`/`exposed_only` 时开；`max_items` 默认仍 1024 |
| P3 | `SurfaceShell` 每事件一次 HTTP | 2s 内 100 条事件 = 100 次请求（`shell.ts:51-63`） | 事件携带 `before/after` 状态，内存内 patch；只对脏格请求 |
| P4 | 槽位点击延迟 | 普通槽位不等回包，按 1 tick 节流；64 件上限 = 1 次拿起 + 64 次右键 = 65 次点击，约 3 秒。挖掘后的热键槽点击有一次性 500ms 等待（`inventory.js:572-580`） | `distribute` 用 `left` 整组、`right` 单件；不依赖 drag |
| P5 | SSE 连接占用线程 | 固定 4 线程池（`HttpApi.java:68`） | 独立 executor + 单写线程 + 连接级队列 |

## 6. 存量资产迁移（规范未覆盖）

| 编号 | 资产 | 现状 | 影响 |
| --- | --- | --- | --- |
| M1 | `.mc-agent/actions.json` | 2 个动作引用 `set_block`/`collect` | 改名后失效，需一次性重写或提供别名映射 |
| M2 | `prompts/mc-agent-system.md:6-10` | 直接点名 `view`/`scan_blocks`/`set_block`/`run_method` | 必须同步改成新工具名，否则 LLM 会调用不存在的工具 |
| M3 | `tests/semantics/client-mod-adapter.test.ts:142-150` | 断言 `worldInfo/canSee/raycast` | 删除客户端只读后必须删/改写这些用例 |
| M4 | `tests/semantics/contracts.test.ts`、`contract-diff.test.ts` | 依赖 `evidence/attribution/diff` 形状 | 若按 §3.4 改 `ActionResult`，这两处需重写（也是 S11 的理由） |

## 7. 落地顺序的依赖结论

规范给的 Phase 1→4 顺序成立，但三条前置依赖必须提前到 Phase 1，否则后面无法验收：

1. 事件维度（S1）与背包/窗口事件产出（S2）——否则 `WorldStore` 与 `window.*` 的事实源不完整。
2. 熔炉 `ContainerData` accessor（S3）与 `/raycast` 正确签名（S4）——否则 `act.work.smelt_*` 与 `act.block.mine` 的权威断言无法实现。
3. `AbortSignal` 贯穿 `BodyPort` 与两个适配器——否则 §6.1 的实时抢占与 C2 只能退化成"动作结束后停机"，这正是现有实现的缺陷。

按修正后的规范，Phase 2 的 conformance 可以在不改架构的前提下双端全绿；Phase 3 的 `inv.distribute` 需要接受"click 为主、drag 可选"的实现，并在验收里把时间上限写成可观测值而不是隐含假设。

## 8. 第二轮核对（对外部反馈的验证）

外部反馈指出的 4 处偏差逐条核对，结论与处理如下；规范已按核对结果修订，报告同步改判。

| 项 | 反馈内容 | 核对结果 | 处理 |
| --- | --- | --- | --- |
| 1 | §1.1-7 漏检模块级全局变量 | **属实**。`packages/execution/src/contract/engine.ts:16-17` 有 `let changeCursor: EventCursor \| undefined` 与 `let changeBaselineReady`，其中 `changeCursor` 正是本不变量要求挂到实例上的游标 | 判定改为需修正；规范 §5.1 增加迁入 `StateDiffEngine` 的条目 |
| 2 | P4 高估 `act.inv.distribute` 的点击数 | **属实**。以 64 件上限计，最坏 1 次拿起 + 64 次右键 = 65 次；普通槽位不等回包，按 1 tick 节流约 3 秒；`inventory.js:572-580` 的 500ms 只在挖掘后的热键槽点击出现 | 风险表改为 ≤65 次 / 约 3 秒；规范 §7.2-3 写入点击预算 |
| 3 | 铁砧改名的包名与字段名 | **属实**。1.20.1 继承 `minecraft-data/data/pc/1.20/protocol.json`，包名 `name_item`、字段 `name`；mineflayer 的 `anvil.js:27` 已是 `bot._client.write('name_item', { name })` | 规范 §4.3 改为 `name_item` / `name`；本报告原写的 `rename_item` / `itemName` 作废 |
| 4 | Mod 目录不可改名 | **属实**。`splitEnvironmentSourceSets()` 固定 `src/main` / `src/client`，规范正文原写的 `mods/mcagent/server` 是错的 | 规范全文改回 `src/main` / `src/client`；TS 包名标注为可沿用现有目录 |

反馈自身另有两处小偏差，按更准确的一侧写入规范：

- 拒绝 `button 40` 的断言在 `prismarine-windows` 的 `acceptClick`（`lib/Window.js:25-32`），不存在 `acceptSwapClick` 这个方法。
- 删除 `drag` / `double_click` / `swap_offhand` 后剩 **7** 种 `ClickMode`（`left/right/shift_left/shift_right/swap_hotbar/drop_one/drop_stack`），不是 6 种；规范按 7 种写。

本报告 §2 中标为需修正的条目与 §3 的 S1–S11，均已在 `docs/mc-agent-v2-spec.md` 的对应章节落地；报告保留原判定与证据，作为核对记录，不再代表规范当前文本。
