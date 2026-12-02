# 运行 mc-agent

运行智能体前先启动服务端与常驻进程（`tools/bench.sh` 会自行管理 server）：

```sh
tools/server-up.sh                                   # Fabric 1.20.1 dev server + 只读观测 Mod (:8765)
tools/agent-up.sh --server 127.0.0.1:25565 --user Bot  # 常驻身体拥有者（默认 mineflayer 后端）
tools/reset-world.sh 5002                            # 需要固定种子重置世界时（重置后需重启 agent）
```

- **系统提示**：[`prompts/mc-agent-system.md`](../prompts/mc-agent-system.md)（对齐固定 15 工具 MCP 面、Flow IR 与 guards）。
- **MCP 桥接**：[`apps/agent/dist/main-bridge.js`](../apps/agent/dist/main-bridge.js) 通过 Unix socket 连接常驻进程，向客户端暴露固定 15 个工具。
- **真实客户端后端（ClientMod）**：

```sh
MCAGENT_PROFILE="<launcher>/profiles/1.20.1-Fabric 0.19.5" tools/client-up.sh
tools/agent-up.sh --backend client-mod --user Agent
```

---

## 方式 1 — 单次脚本 prompt（headless）

```sh
tools/run-prompt.sh prompts/scenarios/mine-wood-to-vein.md
tools/run-prompt.sh "挖 5 个原木并合成木镐"
tools/run-prompt.sh <file> --model <provider/model> --agent mc-agent
```

跑完单次目标即结束，使用 `prompts/mc-agent-system.md` 对应的 OpenCode `mc-agent` 配置，不做离线独立判定。

## 方式 2 — 固定 benchmark（独立验收器）

```sh
tools/bench.sh
tools/bench.sh --tasks T1,T3 --seeds 5001,5002 --model <provider/model>
```

[`tests/eval/runner.mjs`](../tests/eval/runner.mjs) 自动按 `重置世界 → 启动 resident → 放置夹具 → headless 执行目标 → 独立验收器直读观测 Mod → 记录 episode` 流程执行：

- 任务定义：`scenarios/tasks/<id>.json`
- 独立验收器：`tests/eval/verifiers/<id>.mjs`
- 输出目录：默认 `/tmp/opencode/bench/`（可通过 `--out` 指定）

## 方式 3 — 交互式 MCP 会话

1. 先按上文启动 `server-up.sh` 与 `agent-up.sh`（Mineflayer 或 ClientMod）。
2. 在支持 MCP 的客户端中配置 `node <path-to-repo>/apps/agent/dist/main-bridge.js` 并加载 [`prompts/mc-agent-system.md`](../prompts/mc-agent-system.md)。
3. 直接下达自然语言目标即可实时观察并驱动游戏角色。

## 方式 4 — 双端自动化实机夹具（`tests/live/`）

用于回归验证 `OBS`、`CONF`、`BODY`、`NAV`、`MINE`、`PLACE`、`INV`、`WORK`、`FARM`、`ENT`、`FLOW`、`SAFE`、`MCP` 共 245 项实机动作/协议契约（与日常开发服 `25565` 隔离在 `25567`）：

```sh
sh tests/live/server.sh
node tests/live/run.mjs --list
node tests/live/run.mjs                 # Mineflayer
node tests/live/run.mjs --backend client-mod
```

详细前置要求与选项见 [`tests/live/README.md`](../tests/live/README.md)。

---

## 对比一览

| 方式 | 驱动方 | 判定方式 | 适用场景 |
|---|---|---|---|
| `tools/run-prompt.sh` | 自然语言 / prompt 文件 | 无独立验收 | 快速验证单条任务 |
| `tools/bench.sh` | 固定任务套件 | **独立验收器（直读 Mod）** | 端到端评测与对比 |
| 交互式 MCP 会话 | 对话实时下发 | 人工 + 世界观测 | 联调与开放世界探索 |
| `tests/live/run.mjs` | 固定夹具场景 | 服务端事实与事件校验 | 双端回归验收 |
