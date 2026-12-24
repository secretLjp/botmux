# 按机器人限制 Codex App 父会话

在目标机器人的 `bots.json` 条目中合并以下字段，保留原有身份和其他配置。

```json
{
  "cliId": "codex-app",
  "codexAppSandbox": "read-only",
  "reasoningEffort": "high"
}
```

- `read-only` 限制本地文件写入。需要改项目文件时可选 `workspace-write`，Codex 允许写入工作区及其默认临时目录。两种模式均禁止沙箱命令联网，拒绝命令和文件提权请求。即使同时设置 `disableCliBypass: true`，也不会弹出可提权的审批卡。
- 两个字段可以单独设置。新线程使用已有的 `reasoningEffort` 默认值，显式任务档位优先，仍受模型支持范围约束。恢复和分叉沿用原线程档位，已有的显式固定设置仍按原规则处理。
- 该设置覆盖这个机器人的 Codex App 群会话、话题和 headless 任务。若只想限制某个群，请使用独立机器人。普通 Codex CLI 和接入外部服务器的共享终端不受此设置控制。
- Codex 子 Agent 继承父会话沙箱，角色 TOML 不能单独缩权。群角色用于说明分工。MCP、浏览器等工具有各自的授权，需另行限制。

## 迁移和回退

先等在途任务结束，再按现有流程重新加载机器人配置并重建 worker。已运行的进程不会即时变更权限。持久终端的沙箱与新配置不一致时会冷启动 runner，再按原规则恢复线程。

删除 `codexAppSandbox` 并重建 worker 可恢复旧行为，包括原来的全访问沙箱和 `disableCliBypass` 审批规则。回退到不识别该字段的旧版也会失去限制。还原推理默认值时，将 `reasoningEffort` 改回原值或删除。
