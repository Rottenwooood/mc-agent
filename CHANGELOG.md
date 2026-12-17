# mc-agent

## v0.1.0 · 2026-12-17

mc-agent 的首个公开版本面向 Minecraft Java 1.20.1。语言模型可以通过 MCP 控制 Mineflayer 或真实 Fabric 客户端，借助服务端观测核对动作结果。

- 17 个 MCP 工具提供 76 个操作，支持导航、采集、物品管理、建造、实体交互和逐 tick 控制。
- Flow 支持组合动作、守卫、预算和后台执行。Watch 可以在模型推理期间响应世界变化。
- 世界记忆、跨世界知识与可执行技能分别存储。旧版技能生命周期接口已移除，升级前请备份数据并使用新目录。
- 修复视野丢失误报击杀、实体交互未观察到变化仍报告成功、上半砖缺少侧面支撑的问题。请同步更新服务端 Mod 和 Agent，旧版观测端无法提供新增的死亡证据。

**安装**

下载 `mcagent-0.1.0.jar`，与 Fabric API 一起放入服务端的 `mods/`。使用真实客户端时也要安装到客户端。构建验证使用 Fabric Loader 0.19.5 和 Fabric API 0.92.12+1.20.1。下载源码后用 Node.js 24+ 和 pnpm 10 运行 `pnpm install --frozen-lockfile`、`pnpm build`。启动和 MCP 配置见 [README](https://github.com/Rottenwooood/mc-agent/blob/v0.1.0/README.md)。

**验证范围**

TypeScript 和 Fabric 构建通过。离线测试 425 项通过、12 项跳过。隔离 Fabric 服务端上 Mineflayer 抽测 9 项全部通过，覆盖 OBS-01、MINE-11、FLOW-01、FLOW-02、SAFE-14、MCP-01、MCP-08、V4-07、V4-08。未全量复跑 256 项双后端夹具，也未验证完整的自主通关。旧版 G3 脚本依赖已移除的接口，请勿用于本版本评测。
