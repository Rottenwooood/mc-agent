# mc-agent

**mc-agent 是一个让语言模型在实时运行的 Minecraft 世界里观察、规划和行动的 MCP 运行时。**

服务端 Fabric Mod 提供世界观测和动作前后的证据。模型可以调用单个动作，也可以提交 Flow，由运行时逐步执行、监视危险并在必要时交出身体控制权。无头 Mineflayer 和 Fabric 真实客户端共用同一套上层接口。

[v0.1.0 发布包](https://github.com/Rottenwooood/mc-agent/releases/tag/v0.1.0) 提供适用于 Minecraft Java 1.20.1 的 Mod。运行 Agent 还需要本仓库的 Node.js 工作区。

---

## 1. 核心设计原则

| 机制 | 实现方式 |
|---|---|
| 服务端权威观测 | `mods/mcagent` (`main`) 在服务端主线程提供只读观测；世界快照仅暴露从玩家连通可达的开放空腔表面壳，未打开容器不透视槽位 |
| 三值逻辑与因果诚实 | Kleene 三值（`true \| false \| undefined`），未知（`undefined`）永不塌缩为 `false`；效果轴（`effectStatus`）与控制轴（`controlStatus`）正交，严格执行 `pass ⇒ changed`（已满足且无变化返回 `no_op`） |
| 双控制驱动同源上层 | `mineflayer` 与 `client-mod` 均只实现薄 `BodyPort`；L1/L2/L3 逻辑与安全策略全仓唯一，不在驱动层写业务策略 |
| 不时停与分层抢占 | LLM 思考期间世界继续运行；`L1Kernel` 统一仲裁 `body` lease、物理停机 barrier、20 Hz `body__motion` 流、Session 生存规则、Scoped Guards 与 Watchers |
| 固定 17 工具 MCP 面 | 通过 `flow__run` / `flow__lib` 编排与保存动作，通过 `memory` 记录世界事实，通过 `knowledge` 复用知识 |

---

## 2. 架构与仓库结构

```text
[LLM / MCP client]
   │ stdio (JSON-RPC, 固定 17 工具)
   ▼
[apps/agent/dist/main-bridge.js]   薄桥，断线按需重连 resident
   │ Unix socket (newline-delimited JSON)
   ▼
[apps/agent/dist/main-resident.js] ResidentRuntime（单一身体拥有者）
   ├── L3/Knowledge: packages/flow (Flow IR, lib.std.*, lib.guard.*) + packages/knowledge
   ├── L2/Stdlib:    packages/stdlib (nav, block, inv, work, farm, entity)
   ├── L1/Kernel:    packages/kernel (lease, 20Hz motionStream, guards, watchers, rules)
   ├── World/Schema: packages/world (v2 WorldStore) + packages/schema (OP_CATALOG)
   ├── BodyPort  ──► packages/adapters/mineflayer ──► Minecraft Server (:25565)
   │             └─► packages/adapters/client-mod  ──► Fabric ClientMod TCP (:8766)
   └── WorldPort ◄── packages/adapters/observer    ◄── Server Observer HTTP/SSE (:8765)
```

| 目录 | 职责 |
|---|---|
| `packages/schema` | 契约类型、目标/结果信封、17 工具 / 76 操作 `OP_CATALOG`、Flow IR 与参数规范化 |
| `packages/foundation` | HTTP、SSE、JSONL、配置与错误工具 |
| `packages/world` | `WorldStore`（连通空腔表面壳、`air_spans`、实体/背包/区块增量与查询） |
| `packages/adapters/observer` | 对接服务端只读 Mod 的 `WorldPort`（HTTP + SSE） |
| `packages/adapters/mineflayer` | 无头 Mineflayer `BodyPort` 驱动（配合 `patches/mineflayer@4.39.0.patch`） |
| `packages/adapters/client-mod` | 真实 Fabric 客户端 `BodyPort` 驱动（含关键帧投影与相机视线查询） |
| `packages/kernel` | `L1Kernel`、body lease 停机 barrier、20 Hz `motionStream`、Watchers、Guards、生存规则 |
| `packages/stdlib` | L2 原子能力（`nav`、`block`、`inv`、`work`、`farm`、`entity`）与权威 `/tool_eval` 判定 |
| `packages/flow` | L3 `Flow IR` 静态校验与求值器、内置 `lib.std.*` 与守卫模板 `lib.guard.*` |
| `packages/knowledge` | 按世界隔离的事实记忆、跨存档知识与可执行 Flow 库 |
| `packages/interfaces/mcp` | 固定 17 路由 MCP 注册、单源参数校验与紧凑/完整返回格式 |
| `apps/agent` | `ResidentRuntime`、MCP stdio 桥与 OpenCode 插件事件接口 |
| `mods/mcagent` | Fabric 1.20.1 Mod（`main` 只读观测 `:8765`，`client` 本地玩家控制 `:8766`） |
| `prompts/` | 系统提示 [`prompts/mc-agent-system.md`](prompts/mc-agent-system.md) 与示例任务 |
| `scenarios/` & `tests/eval/` | 种子动作/技能、benchmark 任务（`T1`/`T3`）与独立验收器 |
| `tests/live/` | 双端（Mineflayer / ClientMod）自动化实机夹具套件 |
| `tools/` | `server-up.sh` / `agent-up.sh` / `client-up.sh` / `reset-world.sh` / `run-prompt.sh` / `bench.sh` |

---

## 3. MCP 工具面（固定 17 工具）

运行时提供 17 个工具、76 个操作。参数契约见 [操作目录](packages/schema/src/catalog.ts) 和 [模型使用指南](prompts/mc-agent-system.md)。

- 观察与查询用 `obs__look`、`obs__query`。
- 任务动作用 `act__nav`、`act__block`、`act__inv`、`act__work`、`act__farm`、`act__entity`。
- 实时控制用 `body__motion`、`body__hand`、`body__window`、`body__session`。
- 监视、编排和记忆用 `watch`、`flow__run`、`flow__lib`、`memory`、`knowledge`。

---

## 4. 快速开始

**环境要求**：Node.js ≥ 24、pnpm 10、JDK 25（运行 Gradle/Fabric Loom；Mod 编译目标为 Java 17，见 [`env.sh`](env.sh)）、Minecraft 1.20.1 + Fabric。

### 安装与离线检查

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test          # 离线语义与协议单测（集成/实机为 opt-in）
```

### 启动服务端与 Agent

首次启动开发服会生成 `mods/mcagent/run/eula.txt`。阅读并同意 [Minecraft EULA](https://www.minecraft.net/eula) 后按提示设置，再启动服务。默认 Mineflayer 示例使用本地离线测试服，请在该目录的 `server.properties` 中同时设置 `server-ip=127.0.0.1`、`online-mode=false`，仅在本机使用。下面两个进程分别在独立终端运行。

已有 Fabric 服务器可以把 Release 的 `mcagent-0.1.0.jar` 与对应的 Fabric API 放入 `mods/` 后重启，跳过开发服命令。真实客户端后端也需要在客户端安装同版 Mod。构建验证使用 Fabric Loader 0.19.5 和 Fabric API 0.92.12+1.20.1。

```sh
# 1. 启动带只读观测 Mod 的 Fabric dev server（127.0.0.1:25565，观测 HTTP :8765）
tools/server-up.sh

# 2. 启动常驻进程（默认 Mineflayer 后端）
tools/agent-up.sh --server 127.0.0.1:25565 --user Bot
```

在 OpenCode 配置中填写构建后的绝对路径，启用本地 stdio 桥接。

```json
{
  "mcp": {
    "mc-agent": {
      "type": "local",
      "command": ["node", "<path-to-repo>/apps/agent/dist/main-bridge.js"],
      "enabled": true
    }
  }
}
```

连接后先调用 `obs__look`，传入 `{"detail":"brief"}`，检查返回的玩家和世界。默认数据目录为 `.mc-agent/`，可通过 `MCAGENT_DATA_DIR` 指定独立目录。进入新存档时检查世界标识，必要时指定 `MCAGENT_WORLD_ID`。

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

发布时的验证结果见 [版本记录](CHANGELOG.md)。执行 `node tests/live/run.mjs --list` 可以列出当前实服用例。请只在[隔离测试世界](tests/live/README.md)运行夹具。

- 结构化观测包含连通区域表面、配方查询和放置模拟。与只使用屏幕像素的实验对比时需披露这些条件。
- 目标离开视野且缺少死亡证据时，战斗返回 `target_lost`。确认目标死亡也不能据此推断击杀者。
- `tests/eval/g3-runner.mjs` 是旧技能接口的历史实验，当前版本不支持。T1/T3 尚未完成多轮模型评测。

---

## 7. 文档索引

- [`docs/mc-agent-v2-spec.md`](docs/mc-agent-v2-spec.md) — 历史架构与验收规范，当前接口以操作目录为准
- [`docs/running-the-agent.md`](docs/running-the-agent.md) — 运行方式与工具入口指南
- [`prompts/mc-agent-system.md`](prompts/mc-agent-system.md) — MCP 17 工具使用规范与系统提示词
- [`tests/live/README.md`](tests/live/README.md) — 双端实机夹具运行说明

---

## 8. 许可证与第三方

代码以 **MIT** 发布，见 [`LICENSE`](LICENSE)。

第三方依赖包括：Fabric API（Apache-2.0）、Gradle Wrapper（Apache-2.0）、Mineflayer / minecraft-data / mineflayer-pathfinder（MIT）。仓库**不包含**任何 Minecraft 游戏资源；Minecraft 为 Mojang / Microsoft 商标，本项目 Mod 仅用于开发与研究。
