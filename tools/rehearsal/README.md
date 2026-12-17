# DeepSeek 实机排练

在仓库根目录运行。需要已接受 EULA 的开发服、缓存完整的 Fabric 1.20.1 环境、本机 Axolotl、Xephyr、xwininfo、Python 3、PipeWire Pulse、ffmpeg、pnpm、OpenCode 及已配置的 DeepSeek 账号。每场会产生模型调用费用。

第一终端执行 `bash tools/rehearsal/start.sh`，等待 Ready。脚本构建当前代码，以临时配置启动 LiveClient 和隔离平坦服。它使用 :97、25567、8765、8766，退出时 Ctrl+C。仅使用该专用世界，排练会重建场地。

第二终端按需逐场运行。每次都启动新 OpenCode 会话，模型收到单场目标和语法说明，自行提交 Flow。程序生成耗时与实际执行耗时分开计算。

```sh
export PATH="$HOME/.opencode/bin:$HOME/.nvm/versions/node/v26.5.0/bin:$PATH"
node tools/rehearsal/run.mjs glass --isolated-live-fixture
node tools/rehearsal/run.mjs buttons --isolated-live-fixture
node tools/rehearsal/run.mjs bucket --isolated-live-fixture
node tools/rehearsal/run.mjs bats --isolated-live-fixture
```

每次运行打印独立输出目录，存放 1920×1080、60 fps、48 kHz 双声道游戏录音的排练原片、模型提示与调用、服务端事件、执行轨迹和通过验收的程序。录屏包含模型等待时间。验收以 verified.json 为准，OpenCode 日志仅供本地调试。游戏世界按原速运行。玻璃逐行先白后黑，间隔 10 tick。十只蝙蝠每只跟踪 10 tick。水桶在外侧高台操作。按钮每个停留 2 tick，共 60 tick，起止有游戏内音符提示。按钮按观测视角验收，蝙蝠使用服务端抽样方向和实体位置作近似检查，无法代表逐帧像素误差。水桶的方块事件可能标为 world，取放由隔离场地、指令记录与状态变化联合核对。服务端在同一 tick 合并的动作可能显示在同一帧。

将输出目录赋给 TAKE 即可复验并检查旧版渲染管线的兼容性。这里只生成测试预览。

```sh
node tools/rehearsal/verify.mjs "$TAKE"
python3 tools/rehearsal/clip.py "$TAKE"
python3 tools/render-devlog-video.py --video "$TAKE/raw.mp4" --trajectory "$TAKE/trajectory.jsonl" --ffmpeg-log "$TAKE/ffmpeg.log" --fps 60 --subtitle 'DeepSeek V4.1 Flash · high' --out-full "$TAKE/check.mp4" --preview
```

Opencode 使用 deepseek/deepseek-flash#high。该别名未锁定具体日期的服务端快照。
