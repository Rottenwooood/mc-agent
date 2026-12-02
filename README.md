# mc-agent

**An embodied Minecraft agent whose every action is judged on server-authoritative evidence.**

A real LLM drives a player-legal body over a fixed 15-tool MCP surface (`67` operations). A server-side read-only Fabric mod provides authoritative world facts, reachable-cavity snapshots, raycasts, recipes, and server `/tool_eval` mining/drop capabilities. Both a headless **Mineflayer** protocol driver and a real **Fabric ClientMod** local-player driver share the exact same upper layers (`world`, `kernel`, `stdlib`, `flow`, `knowledge`, `mcp`).

---

## 1. 核心设计原则

| 机制 | 实现方式 |
|---|---|
| 服务端权威非作弊 | `mods/mcagent` (`main`) 在服务端主线程提供只读观测；世界快照仅暴露从玩家连通可达的开放空腔表面壳，未打开容器不透视槽位 |
| 三值逻辑与因果诚实 | Kleene 三值（`true \| false \| undefined`），未知（`undefined`）永不塌缩为 `false`；效果轴（`effectStatus`）与控制轴（`controlStatus`）正交，严格执行 `pass ⇒ changed`（已满足且无变化返回 `no_op`） |
| 双控制驱动同源上层 | `mineflayer` 与 `client-mod` 均只实现薄 `BodyPort`；L1/L2/L3 逻辑与安全策略全仓唯一，不在驱动层写业务策略 |
| 不时停与分层抢占 | LLM 思考期间世界继续运行；`L1Kernel` 统一仲裁 `body` lease、物理停机 barrier、20 Hz `body__motion` 流、Session 生存规则、Scoped Guards 与 Watchers |
| 固定 15 工具 MCP 面 | 对外始终暴露 15 个稳定 MCP 工具与统一参数契约（无动态增删与 `tools/list_changed` 抖动）；复杂组合与可复用二级动作通过 `flow__run` / `flow__lib` 与只读 `skill` 规范驱动 |

---

## 2. 架构与仓库结构

```text
[LLM / MCP client]
   │ stdio (JSON-RPC, 固定 15 工具)
   ▼
[apps/agent/dist/main-bridge.js]   薄桥，断线按需重连 resident
   │ Unix socket (newline-delimited JSON)
   ▼
[apps/agent/dist/main-resident.js] ResidentRuntime（单一身体拥有者）
   ├── L3/Knowledge: packages/flow (Flow IR, lib.std.*, lib.guard.*) + packages/knowledge
   ├── L2/Stdlib:    packages/stdlib (nav, block, inv, work, farm)
   ├── L1/Kernel:    packages/kernel (lease, 20Hz motionStream, guards, watchers, rules)
   ├── World/Schema: packages/world (v2 WorldStore) + packages/schema (OP_CATALOG)
   ├── BodyPort  ──► packages/adapters/mineflayer ──► Minecraft Server (:25565)
   │             └─► packages/adapters/client-mod  ──► Fabric ClientMod TCP (:8766)
   └── WorldPort ◄── packages/adapters/observer    ◄── Server Observer HTTP/SSE (:8765)
```

| 目录 | 职责 |
|---|---|
| `packages/schema` | 契约类型、目标/结果信封、15 工具 / 67 操作 `OP_CATALOG`、Flow IR 与参数规范化 |
| `packages/foundation` | HTTP、SSE、JSONL、配置与错误工具 |
| `packages/world` | `WorldStore`（连通空腔表面壳、`air_spans`、实体/背包/区块增量与查询） |
| `packages/adapters/observer` | 对接服务端只读 Mod 的 `WorldPort`（HTTP + SSE） |
| `packages/adapters/mineflayer` | 无头 Mineflayer `BodyPort` 驱动（配合 `patches/mineflayer@4.39.0.patch`） |
| `packages/adapters/client-mod` | 真实 Fabric 客户端 `BodyPort` 驱动（含关键帧投影与相机视线查询） |
| `packages/kernel` | `L1Kernel`、body lease 停机 barrier、20 Hz `motionStream`、Watchers、Guards、生存规则 |
| `packages/stdlib` | L2 原子能力（`nav`、`block`、`inv`、`work`、`farm`）与权威 `/tool_eval` 判定 |
| `packages/flow` | L3 `Flow IR` 静态校验与求值器、内置 `lib.std.*` 与守卫模板 `lib.guard.*` |
| `packages/knowledge` | `ActionLibrary`（校验即激活，支持 `draft:true` 与回归回退）与 `SkillLibrary` / `working.md` / `checkpoint` |
| `packages/interfaces/mcp` | 固定 15 路由 MCP 注册、单源参数校验与紧凑/完整返回格式 |
| `apps/agent` | `ResidentRuntime`、MCP stdio 桥、上下文宿主机压缩（`contextHost`） |
| `mods/mcagent` | Fabric 1.20.1 Mod（`main` 只读观测 `:8765`，`client` 本地玩家控制 `:8766`） |
| `prompts/` | 系统提示 [`prompts/mc-agent-system.md`](prompts/mc-agent-system.md) 与示例任务 |
| `scenarios/` & `tests/eval/` | 种子动作/技能、benchmark 任务（`T1`/`T3`）与独立验收器 |
| `tests/live/` | 双端（Mineflayer / ClientMod）自动化实机夹具套件 |
| `tools/` | `server-up.sh` / `agent-up.sh` / `client-up.sh` / `reset-world.sh` / `run-prompt.sh` / `bench.sh` |

---

## 3. MCP 工具面（固定 15 工具）

运行时向模型暴露 15 个固定工具（详细用法与示例见 [`prompts/mc-agent-system.md`](prompts/mc-agent-system.md)，完整 `Flow IR` 签名可通过 `skill` 读取内建只读文档 `flow-ir-spec`）：

- **观测与查询**：`obs__look`、`obs__query`（`inventory` / `inspect` / `raycast` / `inspect_view` / `pixel_raycast` / `recipes` / `memory`）
- **高层能力（L2）**：`act__nav`、`act__block`（`mine` / `place`）、`act__inv`（`equip` / `distribute` / `collect` / `transfer`）、`act__work`（`craft` / `smelt_load` / `smelt_take` / `enchant` / `anvil` / `trade` / `strip`）、`act__farm`（`till` / `plant` / `harvest`）
- **低层身体原语（L0/L1）**：`body__motion`（`stream` / `aim` / `steer` / `walk` / `track` / `stop`）、`body__hand`（`select` / `mine` / `use_block` / `use_entity` / `attack` / `hold`）、`body__window`（`click` / `button` / `rename` / `trade` / `close`）、`body__session`（`state` / `join` / `leave` / `respawn` / `chat` / `command`）
- **监视、编排与记忆**：`watch`、`flow__run`、`flow__lib`、`skill`

---

## 4. 快速开始

**环境要求**：Node.js ≥ 24、pnpm 10、JDK 25（运行 Gradle/Fabric Loom；Mod 编译目标为 Java 17，见 [`env.sh`](env.sh)）、Minecraft 1.20.1 + Fabric。

### 安装与离线检查

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test          # 离线语义与协议单测（集成/实机为 opt-in）
```

### 启动服务端与 Agent

```sh
# 1. 启动带只读观测 Mod 的 Fabric dev server（127.0.0.1:25565，观测 HTTP :8765）
tools/server-up.sh

# 2. 启动常驻进程（默认 Mineflayer 后端）
tools/agent-up.sh --server 127.0.0.1:25565 --user Bot
```

在 MCP 客户端配置 stdio 桥接：

```json
{
  "mcp": {
    "mc-agent": {
      "command": ["node", "<path-to-repo>/apps/agent/dist/main-bridge.js"],
      "enabled": true
    }
  }
}
```

### 切换到真实客户端后端（ClientMod）

```sh
MCAGENT_PROFILE="<launcher>/profiles/1.20.1-Fabric 0.19.5" tools/client-up.sh
tools/agent-up.sh --backend client-mod --user Agent
```

> 更多运行方式（单次 headless prompt、OpenCode 交互会话、benchmark）见 [`docs/running-the-agent.md`](docs/running-the-agent.md)。

---

## 5. 观测与控制 Mod（`mods/mcagent`）

一个 jar 划分两个隔离源集：

| 源集 | 作用 | 默认监听 |
|---|---|---|
| `main` | 服务端只读观测（**不写世界**）：`/health`、`/snapshot`、`/events`、`/tags`、`/raycast`、`/recipes`、`/tool_eval`、`/stream` (SSE) | `127.0.0.1:8765` |
| `client` | 真实客户端本地玩家控制（TCP JSON-Lines：移动/瞄准/挖掘/交互/窗口输入与关键帧查询） | `127.0.0.1:8766` |

---

## 6. 验证状态与已知边界

### 已验证
- **离线构建与单测**：`pnpm build`、`pnpm typecheck` 与 `pnpm test` 通过（31 个测试文件通过 / 1 个集成文件默认跳过；362 项测试通过 / 12 项实机 opt-in 跳过）。
- **双端实机夹具套件**：[`tests/live/run.mjs`](tests/live/run.mjs) 提供 245 项可执行实机用例（238 个计划编号 + 7 项 `FARM` 补充，覆盖 `OBS`、`CONF`、`BODY`、`NAV`、`MINE`、`PLACE`、`INV`、`WORK`、`FARM`、`ENT`、`FLOW`、`SAFE`、`MCP`），`Mineflayer` 与 `ClientMod` 双后端在隔离 Fabric 1.20.1 服务上全量通过（245/245）；用法见 [`tests/live/README.md`](tests/live/README.md)。
- **Mineflayer 挖掘补丁**：仓库通过 [`patches/mineflayer@4.39.0.patch`](patches/mineflayer@4.39.0.patch) 修复了 `digging.js` 零 tick 边界余量与本地假空气提前 resolve 问题，并在 1.20.1 实机上复跑 `MINE-11` / `MINE-19` 连续 12 轮（24/24）及 `CONF-05` + `MINE` 全组（20/20）通过。

### 已知边界与待完成项
- **实机夹具覆盖范围**：[`tests/live/run.mjs`](tests/live/run.mjs) 已实现 245 条（含 238 条原规划编号），尚有约 20 条规划编号未纳入可运行夹具。
- **端到端 LLM 基准**：`tools/bench.sh`（`T1` / `T3`）与 `tests/eval/g3-runner.mjs` 尚未在 Phase 5 定型后重跑全量多轮评测。
- **Mineflayer 挖掘余量假设**：`1 tick`（50 ms）余量面向正常 20 TPS 服务端；在持续低 TPS 或剧烈网络抖动下不保证零失败，超时与归因仍依赖服务端权威结果兜底。

---

## 7. 文档索引

- [`docs/mc-agent-v2-spec.md`](docs/mc-agent-v2-spec.md) — v2 + Phase 5 架构、分层不变量、协议与验收规范
- [`docs/running-the-agent.md`](docs/running-the-agent.md) — 运行方式与工具入口指南
- [`prompts/mc-agent-system.md`](prompts/mc-agent-system.md) — MCP 15 工具使用规范与系统提示词
- [`tests/live/README.md`](tests/live/README.md) — 双端实机夹具运行说明

---

## 8. 许可证与第三方

代码以 **MIT** 发布，见 [`LICENSE`](LICENSE)。

第三方依赖包括：Fabric API（Apache-2.0）、Gradle Wrapper（Apache-2.0）、Mineflayer / minecraft-data / mineflayer-pathfinder（MIT）。仓库**不包含**任何 Minecraft 游戏资源；Minecraft 为 Mojang / Microsoft 商标，本项目 Mod 仅用于开发与研究。
