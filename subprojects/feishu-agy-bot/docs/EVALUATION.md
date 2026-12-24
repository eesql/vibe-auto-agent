# 飞书 Bot 对接本机 / 云端 Antigravity 技术评估报告

- **评估日期**：2026-12-23
- **关联任务**：`TK-108`
- **子项目路径**：`subprojects/feishu-agy-bot/`

---

## 1. 总体结论

**完全可行。** 在现有 `vibe-auto-agent` 的技术经验基础上，单开轻量通用的 `subprojects/feishu-agy-bot/` 子项目，已验证可以通过 **`lark-cli` 出站长连接 + `agy` CLI `stream-json` 会话续接（方案 A）** 实现：

1. 将飞书私聊/群聊消息、引用回复、合并转发聊天记录、截图附件与飞书文档链接自动采集并脱敏归一化；
2. 零公网入站端口对接**本机 Antigravity**、**自管云主机（如 `t150`）**或**Google 官方托管云端 Antigravity（`--remote-agent`）**；
3. 在飞书话题（Thread）内进行多轮只读代码评估与 Spec 修订，点击 Card 2.0 按钮后拍板落盘标准 Spec Markdown，并预留二期无缝衔接自动开发测试的 `Phase2ExecutorPort` 契约。

---

## 2. 现有主工程（`vibe-auto-agent`）复用边界与 5 处真机协议断层

主工程已具备 SQLite WAL 状态机、安全脱敏、飞书卡片与多源采集思路，但直接启动其 `scripts/run-daemon.ts` 无法跑通真实「飞书消息 → Antigravity 评 Spec」链路，本子项目定位并逐一修复了以下 5 处断层：

| # | 主工程现状位置 | 实测断层 / 隐患 | 本子项目修复方案 |
|---|---|---|---|
| 1 | `src/harness/antigravity-adapter.ts` | 拼装 `agy run --headless --profile ... --fresh-context`，实测 `/Users/murk/.local/bin/agy` **无这些参数** | 改用实测官方契约：`agy -p "<prompt>" --mode plan --sandbox --output-format stream-json [--conversation <id>] [--add-dir <dir>] [--remote-agent --project <id>]` |
| 2 | `src/feishu/event-daemon.ts:51` | 使用 `stdio: ["ignore", "pipe", "pipe"]`；无界 `lark-cli event consume` 将 stdin EOF 视为优雅退出信号，真机启动即退 | `dual-daemon.ts` 改用 `stdio: ["pipe", "pipe", "pipe"]` 并保持 `stdin` 开启，支持指数退避自动重连与 `SIGTERM` 优雅退出 |
| 3 | `scripts/run-daemon.ts` | 仅监听单路 `im.message.receive_v1`，未并发消费 `card.action.trigger`，且未绑定业务回调 | `dual-daemon.ts` 双子进程并发订阅 `im.message.receive_v1` 与 `card.action.trigger`（共享同一本地 UDS Bus） |
| 4 | `src/feishu/bot-transport.ts` & `src/intake/collector.ts` | ① `parseUserMessageEvent` 未适配 `lark-cli v1.0.100` 扁平字段（`sender_id`/`content`）；② 去重误用 `event_id` 而非官方推荐的 `message_id`；③ `collector.ts` 调用了不存在的 `im +messages-get`；④ Card 1.0 延迟更新未传 `open_ids` 会触发 `300090` 错误 | ① `event-parser.ts` 优先解析扁平 Schema 并兼容嵌套；② `im.message` 按 `msg:<message_id>` 去重；③ 改用 `im +messages-mget` 与 `merge_forward` 子消息展开；④ 全面采用 **Card 2.0 (`"schema": "2.0"`)** |
| 5 | `src/feishu/event-daemon.ts` 准入 | `allowedChatIds` 与 `allowedUserIds` 全局 `AND`，导致同时配群与个人白名单时**私聊全部被误杀** | `session-service.ts` 实施**分级白名单**：私聊校 `ALLOWED_USER_IDS`，群聊校 `ALLOWED_CHAT_IDS`，锁定 Spec 写文件严格校 `ALLOWED_USER_IDS` |

---

## 3. 本机 vs 自管云主机 vs 官方云端 Antigravity 对接对比

| 维度 | 模式 1：本机 Mac (`agy` CLI) | 模式 2：自管云主机 (`t150` Ubuntu + `agy` CLI) | 模式 3：官方云端 (`agy --remote-agent`) | 模式 4：本机桌面 App (`ConversationService`) |
|---|---|---|---|---|
| **代码执行位置** | 本机开发机 | 24h 在线 `t150` 云主机 | Google Cloud 托管远端环境 | 本机 Antigravity 桌面 App |
| **入站公网端口** | 不需要（WebSocket 出站） | 不需要（WebSocket 出站） | 不需要（网关极薄） | 不需要 |
| **多轮飞书话题续接** | 原生支持（`--conversation <id>`） | 原生支持（`--conversation <id>`） | 原生支持（`--conversation <id>`） | 官方公开 API 仅含 `Create/Get/List/Update/Delete`，不便流式多轮追问 |
| **飞书截图附件多模态** | 支持（`--add-dir <attachmentsDir>`） | 支持（`--add-dir <attachmentsDir>`） | **受限**：本地下载附件无法直传云端沙箱（一期降级为文本/元信息提示） | 需人工拷贝至桌面 App |
| **合盖/离线可用性** | 笔记本合盖即断 | **24h 全天候在线**（需 `enable-linger`） | 网关放 `t150` 即 24h 在线 | 依赖桌面 App 常开 |
| **桌面/终端接管** | 随时 `agy -r <conv_id>` | SSH 上 `t150` 执行 `agy -r <conv_id>` | `agy --remote-agent -r <conv_id>` | 桌面侧边栏直接可见 |
| **推荐阶段** | **一期本机联调首选** | **一期稳定后 24h 常驻首选** | 纯 GitHub/云端项目按需开启 | 暂不作为主通道 |

---

## 4. 飞书长连接单活约束与 `t150` 上线切流清单

> **关键约束**：同一飞书自建应用在 WebSocket 长连接模式下，**禁止同时在本机 Mac 和 `t150` 启动 `lark-cli event consume --as bot`**，否则飞书服务端会将消息与卡片回调随机分流到两台主机，导致本地 SQLite 会话状态割裂。

后续将本子项目切流至 `t150`（Ubuntu 3.6GiB RAM）常驻时，按以下 4 步单活切换：
1. 在 `t150` 完成 `sudo loginctl enable-linger ubuntu`、安装 `lark-cli >= 1.0.100`（完成 `--as bot` 授权）并暴露 `agy` 到 `PATH`（完成登录缓存）；
2. 在 `t150` 的 `.env` 中设置 `MAX_CONCURRENT_AGY_TURNS=1`（控制 3.6GiB 内存峰值）与显式 `ALLOWED_USER_IDS`/`ALLOWED_CHAT_IDS`；
3. 先停止本机 Bot 进程，再在 `t150` 运行 `npm run preflight` 全绿后通过 `systemd --user`（`KillSignal=SIGTERM`, `TimeoutStopSec=30`）拉起 `node dist/scripts/run-bot.js`；
4. 验证白名单群与私聊收发后完成切流。

---

## 5. 二期演进路径（打通全流程开发与测试）

一期已在 `src/orchestrator/phase2-port.ts` 预留了 `Phase2ExecutorPort.onSpecConfirmed(record: SpecHandoffRecord)` 交接契约。二期只需实现一个 `WorktreeDevPhase2Executor` 替换默认的 `NoopPhase2Executor`：
1. 收到 `SpecHandoffRecord`（含 `repoDir`、`specPath`、`specSha256`、`agyConversationId`）后，在目标仓库自动拉起隔离 `git worktree` 分支；
2. 复用同一 `agyConversationId` 将 `agy -p` 从 `--mode plan` 切换为 `--mode auto --sandbox`，指示按锁定 Spec 执行 TDD 编码；
3. 自动运行目标仓库 `typecheck` / `test` / `build`（及可选 Playwright E2E），将验证报告与 diff 摘要回传原飞书话题卡片；
4. 业务方/Owner 点击飞书卡片【创建 PR / 合并】后完成全闭环。
