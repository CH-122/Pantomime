# Pantomime

可嵌入任意 Web 宿主的**操作型智能体**：扫描当前页结构 → 服务端决策 → 在页面上逐步执行（点击 / 填写 / 悬停揭开等），并通过悬浮助手与用户对话。

> 本仓库与具体业务系统解耦；宿主只需引入 SDK 产物并提供少量挂载参数。

**Agent 怎么跑起来的（人读版）：** [docs/agent-运行流程.md](./docs/agent-运行流程.md)  
**对照源码的流程规格：** [docs/superpowers/specs/2026-12-01-agent-runtime-flow.md](./docs/superpowers/specs/2026-12-01-agent-runtime-flow.md)

---

## 特性

- **嵌入式 SDK**：打包 React + Shadow DOM，宿主无需安装 `react`，样式与宿主隔离
- **观察—行动闭环**：精简 a11y / 页面快照 → LLM（或规则）决策一步 → 本地执行 → 再扫描
- **按需深扫**：扁平快照不够时服务端下发 `enrich`，SDK 补充区域与条件操作后再规划
- **悬停操作**：合成事件无法触发 CSS `:hover` 时，按结构揭开行内隐藏控件，由模型语义选择
- **Console**：系统知识库管理台骨架（对接系统、需求/代码/关系/图谱占位）+ 能力剧本草稿/发布

---

## 仓库结构

```
Pantomime/
├── libs/
│   ├── agent-protocol/     # @pantomime/agent-protocol  共享类型与协议
│   └── agent-sdk/          # @pantomime/agent-sdk       宿主嵌入 SDK（Widget / 扫描 / 执行）
├── packages/
│   ├── agent-server/       # @pantomime/agent-server    NestJS：Chat + 治理 API
│   └── agent-console/      # @pantomime/agent-console   系统知识库管理台
├── db/init/                # PostgreSQL 初始化 SQL
├── docs/                   # 设计说明
├── scripts/                # 冒烟脚本
├── docker-compose.yml
└── package.json
```

| 包名 | 职责 |
|------|------|
| `@pantomime/agent-protocol` | `PageSnapshot`、`ChatRequest` / `ChatResponse`、`RuntimeDecision`、Manifest 等类型 |
| `@pantomime/agent-sdk` | `mountAgentWidget`、页面扫描、UI 执行器、流式 Chat 客户端 |
| `@pantomime/agent-server` | `/v1/chat` 决策与流式输出；草稿 / 发布 Manifest |
| `@pantomime/agent-console` | 系统知识库管理台（骨架）+ 能力剧本编辑发布 |

---

## 技术栈

- **Monorepo**：pnpm workspace
- **服务端**：NestJS、TypeORM、PostgreSQL
- **决策**：OpenAI 兼容 API（可选；未配置时走规则引擎）
- **SDK**：TypeScript、Vite 库构建（内含 React）
- **Console**：React + Vite

---

## 快速开始

### 环境要求

- Node.js 20+
- [pnpm](https://pnpm.io/) 12+
- PostgreSQL 16（本地 Compose 或远程实例）

### 安装

```bash
pnpm install
cp .env.example .env   # 按需修改
```

### 方式 A：Docker Compose（库 + 服务）

```bash
docker compose up -d --build
# API: http://127.0.0.1:8787
# 可选 Adminer: docker compose --profile tools up -d  → http://127.0.0.1:8080
```

### 方式 B：本地服务 + 远程/本机数据库

1. 配置 `.env` 中 `DATABASE_URL`、`REDIS_URL`（必填）、`PORT` 等  
2. 先确保 Redis 可达（本机或 `docker compose up -d redis`）  
3. 启动：

```bash
pnpm build
pnpm dev:server      # Nest 热更新，默认 :8787
```

可选并行：

```bash
pnpm dev:console     # 系统知识库管理台（:8788）
pnpm dev:sdk         # SDK 产物 watch 构建
pnpm dev:sdk-demo    # SDK 本地演示页（约 :8790）
```

### 冒烟检查

```bash
pnpm smoke:publish   # 健康检查 → 草稿 → 发布
pnpm smoke:chat      # 同步 Chat 冒烟
```

---

## 配置说明

主要环境变量见 `.env.example`：

| 变量 | 说明 |
|------|------|
| `DATABASE_URL` | PostgreSQL 连接串 |
| `REDIS_URL` | Redis 连接串（必填；checkpoint / 对话摘要缓存） |
| `PORT` | agent-server 端口，默认 `8787` |
| `API_BASE_URL` / `VITE_API_BASE_URL` | 前端调用的 API 根地址 |
| `OPENAI_API_KEY` | 配置后启用 LLM 决策 |
| `OPENAI_BASE_URL` | 兼容网关，默认官方 OpenAI |
| `OPENAI_MODEL` | 模型名 |
| `OPENAI_JSON_MODE` | 是否要求 `json_object`；代理不支持时设 `false` |
| `TYPEORM_SYNC` | 仅调试缺表时临时 `true`；生产用 `db/init` |
| `PANTOMIME_DATA_DIR` | Compose 持久化根目录 |

---

## 宿主接入

1. 构建 SDK：

```bash
pnpm --filter @pantomime/agent-sdk build
```

2. 在宿主中引用**打包产物**（不要直接 alias 到 SDK 源码，以免强迫宿主安装 React）：

```ts
import { mountAgentWidget } from '@pantomime/agent-sdk'
// 样式已打进 JS（Shadow DOM）；一般无需再引 CSS

const handle = mountAgentWidget(document.getElementById('agent-root')!, {
  platformId: 'pantomime',           // 与已发布 Manifest 的 platformId 一致
  apiBaseUrl: 'http://127.0.0.1:8787',
  routerPush: (route) => { /* 可选：对接宿主路由 */ },
  hostActions: {
    // 可选：业务侧能力，供 hostInvoke 调用
  },
  locale: 'zh-CN',
  // defaultOpen: false,          // 默认收起为 FAB
  // draggable: true,             // false 则固定不可拖
  // persistPosition: true,       // false 则不写 localStorage
})

// 卸载
handle.unmount()
```

本地 Vite 联调示例（指向 dist）：

```ts
resolve: {
  alias: {
    '@pantomime/agent-sdk': path.resolve(pantomimeRoot, 'libs/agent-sdk/dist/agent-sdk.js'),
  },
}
```

改 SDK 后执行 `pnpm dev:sdk` 或重新 `build`，再硬刷新宿主。

---

## 运行时概览

```
用户发话
  → SDK 扫描 PageSnapshot（扁平树；必要时 enrich 补 regions）
  → POST /v1/chat（UI Message Stream）
  → 意图识别 + 决策（answer / act / ask / enrich / done …）
  → SDK 执行单步（scrollIntoView → hover/click/fill …）
  → 再扫描，进入下一轮，直到完成或达步数上限
```

**决策类型（节选）**

| `decision.type` | 含义 |
|-----------------|------|
| `act` | 执行一步页面操作 |
| `enrich` | 扁平快照不够，客户端深扫后重发 |
| `answer` / `ask` | 回答或追问 |
| `done` | 本轮结束 |
| `execute` | 兼容 v1：整段 Manifest 步骤 |
| `refuse` | 拒绝执行 |

协议细节见 `libs/agent-protocol`，深扫设计见 `docs/superpowers/specs/`。

---

## 主要 API

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/health` | 健康检查 |
| `GET` | `/v1/runtime/status` | 运行时状态 |
| `POST` | `/v1/chat` | 流式对话 / 决策（UI Message Stream） |
| `POST` | `/v1/chat/sync` | 同步 JSON 决策（脚本 / 冒烟） |
| `POST` | `/v1/platforms/:platformId/drafts` | 创建草稿 |
| `GET` | `/v1/platforms/:platformId/drafts` | 草稿列表 |
| `GET` | `/v1/platforms/:platformId/drafts/:draftId` | 草稿详情 |
| `POST` | `/v1/platforms/:platformId/drafts/:draftId/publish` | 发布草稿 |
| `POST` | `/v1/platforms/:platformId/drafts/:draftId/save-and-publish` | 保存并发布 |
| `GET` | `/v1/platforms` | 对接平台列表 |
| `POST` | `/v1/platforms` | 新建平台 |
| `PUT` | `/v1/platforms/:platformId` | 更新平台（名称/URL/描述） |
| `DELETE` | `/v1/platforms/:platformId` | 删除平台台账 |
| `GET` | `/v1/platforms/:platformId/meta` | 平台详情 |
| `GET` | `/v1/platforms/:platformId/published` | 读取已发布 Manifest |
| `POST` | `/v1/platforms/:platformId/knowledge/documents` | 上传知识文档（multipart `file`） |
| `GET` | `/v1/platforms/:platformId/knowledge/documents` | 知识文档列表 |
| `GET` | `/v1/platforms/:platformId/knowledge/draft` | 知识图草稿 |
| `POST` | `/v1/platforms/:platformId/knowledge/review` | 审阅节点/边 |
| `POST` | `/v1/platforms/:platformId/knowledge/publish` | 手动发布知识包 |
| `GET` | `/v1/platforms/:platformId/knowledge/published` | 最新已发布知识包 |

知识库表结构见 `db/init/003_knowledge.sql`（已有库需手动执行或临时 `TYPEORM_SYNC=true`）。设计见 `docs/superpowers/specs/2026-12-02-platform-knowledge-design.md`。

---

## 常用脚本

| 命令 | 说明 |
|------|------|
| `pnpm build` | 按依赖顺序构建 protocol → server → mapping → sdk |
| `pnpm dev:server` | 开发模式启动 agent-server |
| `pnpm dev:console` | 启动系统知识库管理台 |
| `pnpm dev:sdk` | SDK 库模式 watch |
| `pnpm dev:sdk-demo` | SDK 演示页 |
| `pnpm smoke:publish` | 发布冒烟 |
| `pnpm smoke:chat` | Chat 冒烟 |

---

## 设计原则（简要）

1. **宿主尽量零依赖**：React / 样式打进 SDK；Shadow DOM 隔离  
2. **快照先扁平、按需加厚**：默认 token 省；卡住再 `enrich`  
3. **结构探索 + 模型决策**：滚动、揭开隐藏槽位由 SDK 完成；点哪个由 LLM 语义判断，避免业务词表硬编码  
4. **治理与运行分离**：Mapping 发布 Manifest；Runtime 以快照 +（可选）已发布能力决策  

---

## 许可

Private / 内部项目。未单独声明开源许可前，请勿对外分发。
