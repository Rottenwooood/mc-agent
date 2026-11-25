# 仓库约定

## 每轮修改必须产出 diff

任何一轮只要改动了文件（代码、测试、配置、文档），结束前必须产出一个可复核的 diff 文件：

- 目录：`diffs/`（已在 `.gitignore` 中，避免把补丁重复写进历史）。
- 命名：`<阶段>-<短提交号>.diff`，同名的 `.stat.txt` 放元信息与文件统计。
- 生成：`git show --binary --full-index HEAD > diffs/<阶段>-<短提交号>.diff`。
- 校验：`git apply --check --reverse diffs/<阶段>-<短提交号>.diff` 必须通过。
- diff 原文不直接发在对话里，只报路径、规模、校验结果。

未提交的工作树改动（尚未形成 commit 时）：用 `git diff HEAD --binary --full-index` 生成，命名加 `-wip` 后缀；提交后再补一份对应 commit 的 diff。

## 提交

每个阶段收尾一个 commit；摘要一行写做了什么，正文写为什么。本地提交，不主动 push。
