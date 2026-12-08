# Pantomime

Pantomime 是一套可嵌入任意 Web 宿主的**操作型智能体**框架。系统通过扫描当前页面结构、由服务端完成决策，并在宿主页面上逐步执行操作（点击、填写、悬停揭开等），同时以悬浮助手的形式与用户对话。

本仓库与具体业务系统解耦。宿主侧仅需引入 SDK 打包产物，并提供少量挂载参数即可接入。

想先弄清「助手怎么一步步看页、决策、动手」，可读 [`documents/agent-运行流程.md`](./documents/agent-运行流程.md)。给编码 Agent 的仓库约定见 [`AGENTS.md`](./AGENTS.md)。更多说明文档在 [`documents/`](./documents/)。

---

## 能力概览

| 能力               | 说明                                                                             |
| ------------------ | -------------------------------------------------------------------------------- |
| 嵌入式 SDK         | Vite 库构建内联 React；Shadow DOM 隔离样式；宿主无需安装 `react`                 |
| 观察—行动闭环      | 精简页面快照 → LLM 单步决策 → 本地执行 → 再次扫描                                |
| 按需深扫（enrich） | 扁平快照不足以决策时，服务端下发 `enrich`，SDK 补充区域信息后重发                |
| 悬停与结构揭开     | 在合成事件无法触发 CSS `:hover` 等场景下，按结构揭开隐藏控件，由模型语义选择目标 |
| 治理台（Console）  | 平台知识库（文档 / IA 图谱）管理与发布                                           |
| 知识与运行分离     | Console 发布知识包；Runtime 用快照 +（可选）已发布 IA 先验决策                   |

---

## 仓库结构

```
Pantomime/
├── libs/
│   ├── agent-protocol/     # @pantomime/agent-protocol  共享类型与协议（无运行时）
│   └── agent-sdk/          # @pantomime/agent-sdk       宿主嵌入 SDK（Widget / 扫描 / 执行）
├── packages/
│   ├── agent-server/       # @pantomime/agent-server    NestJS：Chat 编排 + 知识库 API
│   └── agent-console/      # @pantomime/agent-console   系统知识库管理台
├── db/
│   ├── init/               # 过程增量 SQL（Compose 首次建库）
│   └── schema_complete.sql # 终态完整 schema
├── documents/              # 项目说明文档
├── scripts/                # 冒烟与运维脚本
├── docker-compose.yml
└── package.json
```

| 包名                        | 职责                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `@pantomime/agent-protocol` | `PageSnapshot`、`ChatRequest` / `ChatResponse`、`RuntimeDecision` 等跨包契约 |
| `@pantomime/agent-sdk`      | `mountAgentWidget`、页面扫描、UI 执行器、流式 Chat 客户端                   |
| `@pantomime/agent-server`   | `/v1/chat` 决策与流式输出；知识库 API                                       |
| `@pantomime/agent-console`  | 系统知识库管理台（文档 / 图谱 / 运行日志）                                  |

**构建顺序（必须遵守）：** `protocol` → `server` → `console` → `sdk`。根目录 `pnpm build` 已按此顺序编排。

---

## 技术栈

| 层级     | 选型                                                          |
| -------- | ------------------------------------------------------------- |
| Monorepo | pnpm workspace                                                |
| 服务端   | NestJS、TypeORM、PostgreSQL 16、Redis                         |
| 决策     | OpenAI 兼容 API（**必填** `OPENAI_API_KEY`；未配置则 server 启动失败） |
| SDK      | TypeScript、Vite 库构建（内联 React）                         |
| Console  | React + Vite                                                  |

---

## 环境要求

- Node.js 20+
- [pnpm](https://pnpm.io/)（版本见根目录 `packageManager` 字段）
- PostgreSQL 16
- Redis（**必填**；用于跨页 checkpoint 与对话摘要缓存。未配置或不可达时，服务启动失败）

---

## 快速开始

### 1. 安装与配置

```bash
pnpm install
cp .env.example .env   # 按环境修改 DATABASE_URL、REDIS_URL、OPENAI_* 等
```

### 2. 启动方式

**方式 A：Docker Compose（PostgreSQL + Redis + agent-server）**

```bash
docker compose up -d --build
# API 默认：http://127.0.0.1:8787
# 可选 Adminer：docker compose --profile tools up -d  → http://127.0.0.1:8080
```

Compose 网络内请使用服务主机名：`postgres`、`redis`（勿与宿主机 `localhost` 混用）。

**方式 B：本地进程 + 本机 / 远程数据库**

1. 配置 `.env` 中的 `DATABASE_URL`、`REDIS_URL`（必填）、`PORT` 等
2. 确保 Redis 可达（本机实例，或仅启动依赖：`docker compose up -d redis postgres`）
3. 构建并启动：

```bash
pnpm build
pnpm dev:server      # Nest 热更新，默认 :8787
```

可选并行进程：

```bash
pnpm dev:console     # 治理台，默认 :8788
pnpm dev:sdk         # SDK 产物 watch 构建
pnpm dev:sdk-demo    # SDK 本地演示页，约 :8790
```

### 3. 冒烟验证

```bash
pnpm smoke:chat      # 同步 Chat 冒烟（需已配置 OPENAI_API_KEY 且 server 已启动）
```

---

## 配置说明

完整变量说明见 `.env.example`。常用项如下：

| 变量                                 | 说明                                                           |
| ------------------------------------ | -------------------------------------------------------------- |
| `DATABASE_URL`                       | PostgreSQL 连接串                                              |
| `REDIS_URL`                          | Redis 连接串（必填）                                           |
| `PORT`                               | agent-server 端口，默认 `8787`                                 |
| `API_BASE_URL` / `VITE_API_BASE_URL` | 前端调用的 API 根地址                                          |
| `OPENAI_API_KEY`                     | **必填**；未配置则 server 启动失败                             |
| `OPENAI_BASE_URL`                    | 兼容网关地址                                                   |
| `OPENAI_MODEL`                       | 模型名称                                                       |
| `OPENAI_JSON_MODE`                   | 是否要求 `json_object`；部分代理不支持时可设 `false`           |
| `TYPEORM_SYNC`                       | 仅本地缺表调试时可临时设为 `true`；生产以 `db/init/*.sql` 为准 |
| `RUNTIME_TRACE_ENABLED`              | Chat 运行日志是否落库                                          |
| `PANTOMIME_DATA_DIR`                 | Compose 持久化根目录                                           |

数据库 schema 以 `db/init/*.sql` 为过程增量脚本；终态完整快照见 `db/schema_complete.sql`（空库可一次执行）。表间关联不使用外键；完整性由业务层维护。

---

## 宿主接入

1. 构建 SDK：

```bash
pnpm --filter @pantomime/agent-sdk build
```

2. 在宿主中引用**打包产物**（禁止将 alias 指向 `libs/agent-sdk/src`，以免强迫宿主安装 React）：

```ts
import { mountAgentWidget } from '@pantomime/agent-sdk';
// 样式已打入 JS（Shadow DOM）；一般无需再引入 CSS

const handle = mountAgentWidget(document.getElementById('agent-root')!, {
  platformId: 'pantomime', // 与 Console 平台台账 / 知识包的 platformId 一致
  apiBaseUrl: 'http://127.0.0.1:8787',
  routerPush: (route) => {
    /* 可选：对接宿主路由（默认自动兼容 History 与 #/... Hash 路由） */
  },
  // getRoute: () => '/custom/route', // 可选：微前端 / 内存路由自定义读取当前逻辑路由
  hostActions: {
    // 可选：业务侧能力，供 hostInvoke 调用
  },
  locale: 'zh-CN',
  // defaultOpen: false,          // 默认收起为 FAB
  // draggable: true,             // false 则固定不可拖拽
  // persistPosition: true,       // false 则不写入 localStorage
});

handle.unmount();
```

本地 Vite 联调示例（指向 dist）：

```ts
resolve: {
  alias: {
    '@pantomime/agent-sdk': path.resolve(pantomimeRoot, 'libs/agent-sdk/dist/agent-sdk.js'),
  },
}
```

修改 SDK 后请执行 `pnpm dev:sdk` 或重新 `build`，并对宿主页面做硬刷新。

---

## 运行时概览

```
用户发话
  → SDK 扫描 PageSnapshot（扁平树；必要时 enrich 补充 regions）
  → POST /v1/chat（UI Message Stream）
  → 意图识别与决策（answer / act / ask / enrich / done …）
  → SDK 执行单步（scrollIntoView → hover / click / fill …）
  → 再次扫描，进入下一轮，直至完成或达到步数上限
```

| `decision.type`  | 含义                            |
| ---------------- | ------------------------------- |
| `act`            | 执行一步页面操作               |
| `enrich`         | 扁平快照不足，客户端深扫后重发 |
| `answer` / `ask` | 回答或追问                     |
| `done`           | 本轮结束                       |
| `refuse`         | 拒绝执行                       |

协议类型定义见 `libs/agent-protocol`。流式对话使用 `POST /v1/chat`；同步 / 冒烟使用 `POST /v1/chat/sync`。

---

## 常用脚本

| 命令                 | 说明                      |
| -------------------- | ------------------------- |
| `pnpm build`         | 按依赖顺序全量构建        |
| `pnpm dev:server`    | 开发模式启动 agent-server |
| `pnpm dev:console`   | 启动治理台                |
| `pnpm dev:sdk`       | SDK 库模式 watch          |
| `pnpm dev:sdk-demo`  | SDK 演示页                |
| `pnpm smoke:chat`    | Chat 路径冒烟（需 LLM）   |

单包构建 / 类型检查：

```bash
pnpm --filter @pantomime/<pkg> build
pnpm --filter @pantomime/<pkg> typecheck
```

---

## 设计原则

1. **宿主零 React 依赖**：React 与样式内联于 SDK；Shadow DOM 隔离宿主样式。
2. **协议先行**：跨包契约仅定义于 `@pantomime/agent-protocol`；变更后须先构建 protocol，再编译依赖方。
3. **快照先扁平、按需加厚**：默认控制 token；决策受阻时再通过 `enrich` 加深扫描。
4. **结构探索与语义决策分离**：滚动、揭开等由 SDK 完成；具体点击目标由模型语义判断，避免业务同义词硬编码。
5. **知识与运行分离**：知识包经 Console 发布；Runtime 消费快照与（可选）IA 先验；决策依赖 LLM。
6. **Redis 为运行态缓存唯一后端**：checkpoint 与对话摘要不使用进程内 Map 回退。

---

## 许可

Private / 内部项目。未单独声明开源许可前，请勿对外分发。
