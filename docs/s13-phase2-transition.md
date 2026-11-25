# S13 Phase 2 过渡与最终切换清单

当前状态：v2 控制入口是 `ControlSocketServer`（TCP 8766），旧客户端驱动仍由
`ControlHttp`（HTTP 8767）提供，只因为 `apps/agent`、`packages/execution`、
`packages/tasks`、`packages/interfaces/mcp` 仍通过旧 `ControlPort` 真实调用。
新 `packages/kernel` 与两个 BodyPort 适配器不引用旧入口。

## 过渡批次

1. S14：L2 `GlassBoxRunner` 与标准动作接入 `L1Kernel`；旧 `execution` 的身体动作
   逐个改为调用 v2 kernel，旧 guard/reflex/token 的调用方清零。
2. S15：`apps/agent`、MCP 工具面切到 v2 `ResidentRuntime` / `L1Kernel`，旧
   `ControlPort` 构造与旧驱动调用清零。
3. 最终切换提交：只保留 TCP 8766 一个控制入口，删除下列旧实现，不保留转接层：
   - `mods/mcagent/src/client/java/com/mcagent/client/ControlHttp.java`
   - `ClientReads.java`、`ProductionTasks.java`
   - `Digger.java` 的 `breakThrough` 分支
   - `WalkTask.java` / `Nav.java` 的 `allowModify` 与挖掘耦合
   - `packages/adapters/*/src/controlPort.ts` 与旧 `ControlPort` 导出
   - `packages/execution` 的旧身体锁/守卫/反射入口及仍仅被旧驱动使用的引用

在该最终提交前，旧 HTTP 只服务尚未迁移的旧调用方；新部署不新增任何旧接口兼容分支。
