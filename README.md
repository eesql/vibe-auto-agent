# vibe-auto-agent

面向 **飞书妙搭（Spark/Miaoda）+ `lark-cli`** 研发生态的独立中央 **AI Vibe-Coding 编排器**。

借鉴 Uber Vibe 平台工程实践与生产级 Super-agent 架构原则，承接飞书妙搭业务应用的日常轻/中型需求，打通 **「飞书多源需求采集 → 轻重分诊与硬熔断 → 卡片规格确认 → 自动化编码与本地 E2E 视觉验证 → 独立对抗审查 → 人机协同安全发布 → 活规格自动回写」** 全链路闭环。

> **仓库定位**：`vibe-auto-agent` 是独立运行的中央编排总控仓库。被托管的业务应用（如 `ip-mgmt-platform`、`enterprise-prj-mgmt`）保持源码干净，仅需在其各自仓库内维护 `docs/spec.md`（应用级活规格）与 fail-closed 的 `scripts/prepare-dev-env.js`。

---

## 核心设计原则

1. **不造 PaaS、不造 Agent Loop**：飞书妙搭即托管底座，飞书群/卡片即 HITL 控制面，Antigravity / Codex（V1 扩展 DeepSeek）即编码引擎；自研聚焦在**确定性状态机编排、安全护栏、多源归一化、本地 E2E 验证与 `lark-cli` 发布适配**。
2. **结构优于提示词**：需求分诊、重型熔断、高危拦截与文档回写全部由确定性代码与状态机强制执行，不依赖模型临场自觉。
3. **双身份解耦与断点续跑**：交互面使用 `--as bot`（收发飞书消息、推送交互卡片与接收回调），执行面使用 `--as user`（操作妙搭资产与个人视角纪要）；遇 User Token 过期自动持久化 `resume_state` 挂起至 `WAITING_AUTH`，推送 Split-Flow 二维码卡片，扫码后先对账再无损续跑。
4. **双层安全门控**：
   - **CLI 原生门禁**：严格校验 `lark-cli` 顶层 `envelope.ok === true`，永久禁止编码进程自动传 `--yes`；触发 Exit Code 10（`confirmation_required`）强制中断并上报人工。
   - **工作流级 HITL**：覆盖 `git push miaoda main:sprint/default`、`+release-create`、`+access-scope-set` 等高影响写操作；G4 审批单 **30 分钟限时有效**，绑定不可变 `intent_hash` 且单次消费。
5. **Skills 优先 + Code Mode**：不将 100 个 `lark-cli apps` 命令全量注册为 MCP 挤占上下文，而是通过 8 个分层编排 Skill 指导 Agent 在受控 Shell 中按需调用 `lark-cli ... --json`。

---

## 系统架构

```mermaid
flowchart TB
    subgraph L1["1. 飞书协同控制面 (Feishu Control Plane)"]
        Bot["飞书 Bot (--as bot)<br/>@接单 / 交互卡片 / 回调路由 / 卡片原地状态更新"]
        Ingest["多源只读采集器 (--as user)<br/>vc/note/minutes / im / docs / drive / base / task<br/>非受信输入隔离"]
    end

    subgraph L2["2. 编排中枢与状态外置层 (Orchestrator & State)"]
        Triage["两级分诊器 (Fast + Slow Path)<br/>轻/中/重分级 · R1–R4 重型硬熔断"]
        SM["20 态确定性状态机 (SQLite WAL)<br/>断点续跑 · app_id 发布互斥锁 · 外部写四步对账"]
        Spec["三层规格契约<br/>superpowers/specs + superpowers/plans + docs/spec.md"]
    end

    subgraph L3["3. 可插拔编码 Harness 与技能层"]
        Harness["HarnessAdapter 抽象路由<br/>Antigravity (主力编码) / Codex (异构只读审查)"]
        Skills["8 个内建编排 Skill (skills/*/SKILL.md)"]
    end

    subgraph L4["4. 质量门禁与验证层"]
        Offline["离线三合一门禁 (lint + build:prod + test)"]
        E2E["本地 dev 预览 + Playwright 无头 E2E 视觉证据包"]
        Review["独立对抗性 Reviewer (freshContext + read-only)"]
    end

    subgraph L5["5. 安全护栏与妙搭发布适配层"]
        Guard["Pre-Tool Guard + Secret Redactor"]
        Auth["Dual-Identity Auth Broker (Split-Flow 保活)"]
        Release["Spark 发布/回滚适配器 & 四权分离审计器<br/>四端 Git 对齐 · PENDING 审批暂停 · 前滚式回滚"]
    end

    Bot <--> SM
    Bot --> Triage
    Ingest --> Triage
    Triage -->|"命中 R1–R4"| Human["输出《重型需求评估单》转人工<br/>(零代码/零 DB 修改)"]
    Triage -->|"轻 / 中型"| SM
    SM <--> Spec
    SM --> Harness
    Harness <--> Skills
    Harness --> Offline --> E2E --> Review --> SM
    SM --> Guard --> Auth --> Release
```

---

## 需求分级与四道 HITL 关口

### 三档需求分级与重型熔断

| 级别 | 判定特征 | 执行路径 |
|---|---|---|
| **轻型（Light）** | 零 DDL、影响 ≤ 5 文件、不涉及高危权限或跨模块重构 | 跳过 G2 计划审批，确认极简规格（G1）后直入编码与 E2E，保留 **G1 + G3 + G4** |
| **中型（Medium）** | 含 `dev` 库只增幂等 DDL（Expand-Only）、跨前后端多模块但可本地闭环验证 | 走完整 TDD 计划与全关口流程：**G1 + G2 + G3 + G4** |
| **重型（Heavy）** | 命中 **R1**（破坏性 DB 删改/跨应用联动）、**R2**（妙搭硬边界如 Cron `<30m`）、**R3**（核心审批/权限/资金重构）、**R4**（跨模块过多/无法闭环验证）任一红线 | **编码前硬熔断**进入 `ESCALATED_TO_HUMAN`，输出评估单转 Owner 人工评估，零分支、零写入 |

### 四道人机确认关口（HITL-G1 ~ G4）

| 关口 | 名称 | 审批权限 | 核心决策内容 |
|---|---|---|---|
| **HITL-G1** | 规格确认 | 业务方 / Owner | 目标 `app_id`、需求等级、`【来源原文 / 默认提议 / 待拍板问题 ≤3 题】` 与 `E2E Acceptance Assertions` |
| **HITL-G2** | 计划与 `dev` DDL 审批 | **仅 Owner** | TDD `Task N` 清单、改动文件范围、`dev` 只增 SQL 与 `--dry-run` 预检输出（轻型需求自动跳过） |
| **HITL-G3** | 预览验收 | 业务方 / Owner | Playwright E2E 断言报告（Console Error = 0）、关键页截图证据包、独立 Reviewer 结论、`+db-env-diff` 摘要 |
| **HITL-G4** | 生产发布审批 | **仅 Owner**（含服务端 `PENDING` 审批衔接） | 聚合型《上线变更前检审批单》（30 分钟 TTL + 单次消费 `intent_hash`），通过后执行四端 Git 发布、四权核验与 `docs/spec.md` 自动回填 |

---

## 仓库目录结构

```text
vibe-auto-agent/
├── src/
│   ├── config/          # 配置与 Schema 校验 (Zod)
│   ├── lark/            # lark-cli 运行封装 (Envelope / Exit 10) 与双身份 Auth Broker
│   ├── security/        # Pre-Tool Guard 双层门禁与 Secret Redactor 脱敏
│   ├── ledger/          # 20 态 SQLite WAL 状态机、发布互斥锁与飞书 Base 镜像同步
│   ├── intake/          # 飞书多源只读采集与非受信输入隔离
│   ├── triage/          # Fast/Slow Path 分诊器与 R1–R4 重型熔断
│   ├── docs/            # superpowers 三层契约校验与 docs/spec.md 幂等回填
│   ├── feishu/          # 交互卡片构建、Q4 RBAC 回调路由、Bot 收发与卡片原地更新
│   ├── harness/         # 统一 HarnessAdapter 接口、Antigravity/Codex 适配与路由
│   ├── verify/          # 离线三合一门禁、fail-closed dev 预览与 Playwright E2E 打包
│   ├── spark/           # 妙搭发布适配器、四权分离审计与前滚式回滚 (Forward-Revert)
│   └── orchestrator/    # 端到端任务编排驱动器
├── scripts/
│   └── pilot-preflight.ts  # 试点应用上线前健康体检脚本 (P1–P4)
├── skills/              # 8 个面向编码与发布阶段的分层编排 Skill
├── tests/               # 单元测试与轻/中/重全链路离线集成测试 (Vitest)
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

### 内建编排 Skills（`skills/`）

| Skill | 职责说明 |
|---|---|
| `vibe-req-intake-triage` | 多源飞书需求采集、非受信输入隔离与轻/中/重熔断分诊 |
| `vibe-spec-backfill` | 发布完成后按锁定规格与真实发布事实幂等回填 `docs/spec.md` |
| `miaoda-fullstack-guardrails` | 编码与对抗审查阶段强制执行妙搭全栈 10 条黄金约定与静态安全红线 |
| `miaoda-db-three-stage` | Expand-Only 幂等 DDL、verify SQL、Schema 契约测试与三段式晋级 |
| `miaoda-offline-tdd` | 零远端 DB 依赖的四层离线单测循环（L1 领域 / L2 SQL 契约 / L3 fake-db / L4 前端） |
| `miaoda-dev-preview-e2e` | fail-closed 本地 `dev` 环境准备、Playwright E2E 断言与视觉证据包生成 |
| `miaoda-release-4way-sync` | G4 门控发布、外部写意图对账、`PENDING` 审批暂停与四端 Git 对齐 |
| `miaoda-access-role-auditor` | 只读四权分离审计（可见范围 / 协作者 / 角色 / 角色成员），严防越权与空角色 |

---

## 快速开始

### 1. 环境前置要求

- **Node.js**：`>= 22.5`（使用内置 `node:sqlite` 与 ESM，推荐使用 Node 22 LTS）
- **`lark-cli`**：已安装并认证至 `v1.0.100+`（需配置飞书自建应用 `refresh_token`，支持 `--as bot` 与 `--as user` 双身份）
- **Playwright**：用于本地无头浏览器 E2E 断言与截图
- **目标业务应用仓库基线**：需包含 `docs/spec.md` 及 fail-closed 的 `scripts/prepare-dev-env.{js,ts,sh}`

### 2. 安装与校验

```bash
# 安装依赖
npm install

# TypeScript 类型检查
npm run typecheck

# 运行全套单元测试与轻/中/重离线全链路集成测试
npm test

# 编译输出至 dist/
npm run build
```

### 3. 试点应用上线前体检（Preflight）

在接入或向某个妙搭应用发起真实任务前，运行只读前检脚本核验 **P1–P4** 基线（`docs/spec.md` 存在性、`prepare-dev-env` fail-closed 检查、双身份鉴权与 `dev`/`online` 双库状态、四权分离基线审计）：

```bash
npm run preflight -- <app_id> <path-to-app-repo>

# 示例
npm run preflight -- app_17hdrw4phtb external/ip-mgmt-platform
```

---

## 项目现状与路线图

### 当前交付状态（MVP 已完成并跑通首单真环境闭环）

- **MVP-A（全离线闭环）**：✅ 已交付 20 态 SQLite 状态机、双层门禁、`Pre-Tool Guard`、R1–R4 熔断、`superpowers` 契约、飞书卡片与 RBAC 回调。
- **MVP-B（只读真环境 + 本地 `dev` E2E）**：✅ 已交付双身份 Auth Broker、多源只读采集、离线三合一门禁、Playwright E2E 视觉打包、四权审计与 `pilot-preflight`。
- **MVP-C（Harness、发布/回滚、8 个 Skill 与离线集成）**：✅ 已交付 `AntigravityAdapter` / `CodexAdapter`、妙搭发布/回滚适配器、Bot 传输层与卡片原地状态回写。
- **首单真环境闭环验证**：✅ 已在 `ip-mgmt-platform`（`app_17hdrw4phtb`）完成 P1–P4 体检与首单轻型需求真实上线全闭环（飞书接单 → G1 卡片确认 → 编码与本地 Playwright 截图 → 独立只读审查修复 → G3 预览验收 → G4 线上审批 → `status=finished` → 四端 Git 对齐 → `docs/spec.md` 自动回填 → 四权审计通过）。

### 演进规划（V1 → V2）

- **V1（多应用推广与常驻运维闭环）**：
  - 升级 `lark-cli event consume` 常驻事件流守护进程（`[event] ready` 信号、`SIGTERM` 优雅退出、`event_id` 幂等去重）；
  - 评估独立 Review 由外部 Codex CLI 切换为 Antigravity 内部干净上下文只读子智能体，并按需扩展 `DeepSeekAdapter`；
  - 补齐 `collector.ts` 图片附件自动落盘与 `im +messages-edit` 进度刷新；
  - 推广至 3–5 个妙搭应用，启用上线后 T+5m/15m/30m 只读 Canary 巡检与一键前滚式回滚。
- **V2（规模化自治与评测飞轮）**：
  - 建立脱敏历史需求 Golden Dataset 回归评测集、轻量 Watchdog 语义卡死检测、Curator Agent 知识工厂 PR 提案与多应用效能成本看板。

---

## 延伸参考文档（本地 `docs/`）

> 注：仓库 `.gitignore` 已忽略本地 `/docs/` 目录，以下文档仅存于本地规划工作区供查阅：

- `docs/README.md` — 规划设计总索引与 9 项锁定架构决策（ADR D1–D5、Q1–Q4）
- `docs/HANDOFF.md` — MVP 技术交接记录、首单真环境闭环明细与 V1 待评估事项
- `docs/GUIDE-ELI5.md` — 面向业务与协作同学的大白话使用说明
- `docs/design/10~13-*.md` — 场景与边界、总体架构、20 态工作流与 HITL、分阶段路线图
- `docs/research/01~04-*.md` — Uber Vibe、Super-agent 架构、`lark-cli v1.0.100` 与参考仓库调研报告
