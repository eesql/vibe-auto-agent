# feishu-agy-bot

轻量通用型 **飞书 Bot ↔ Antigravity (`agy` CLI)** 需求接转与 Spec 评估确认子项目（Phase 1）。

- **零公网入站端口**：全链路基于 `lark-cli event consume --as bot` WebSocket 出站长连接。
- **双模式兼容**：一套代码同时支持本机/自管云主机（`executionTarget: "local"`）与 Google 官方云端 Agent（`executionTarget: "remote"` via `agy --remote-agent`）。
- **多轮话题澄清与全闭环**：飞书话题（`root_message_id`）与 Antigravity `conversation_id` 1:1 绑定，支持引用消息、合并转发聊天记录、截图附件与飞书文档链接展开；Card 2.0 一键串联 **锁定 Spec → 生成/锁定开发计划（中文短摘要命名）→ 隔离 `git worktree` 自动编码/验证/独立只读审查 → 人工确认推送并创建 PR**（绝不触碰运行中的试用服务或直推 `main`）。

详见技术评估报告：[docs/EVALUATION.md](./docs/EVALUATION.md)。

## 快速开始

```bash
cd subprojects/feishu-agy-bot
npm install
cp projects.example.json projects.json
# 编辑 projects.json 指向你的本地仓库或云端 remoteProjectId
```

配置必要环境变量（至少设置 `ALLOWED_USER_IDS` 或 `ALLOWED_CHAT_IDS` 之一）：

```bash
export ALLOWED_USER_IDS="ou_your_open_id"
export ALLOWED_CHAT_IDS="oc_your_group_chat_id"
export PROJECTS_CONFIG_PATH="./projects.json"
# 可选：
# export BOT_OPEN_ID="ou_bot_open_id"
# export AGY_MODEL="pro"
# export MAX_CONCURRENT_AGY_TURNS="1"
```

### 运行环境自检与测试

```bash
# 运行离线单测与端到端集成测试
npm run typecheck
npm test

# 本机环境与 CLI 连通性预检
npm run preflight

# 启动常驻 Bot（Ctrl+C / SIGTERM 优雅退出）
npm start
```
