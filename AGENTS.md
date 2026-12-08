# AGENTS.md — Pantomime

给编码 Agent 的项目指南。人类入门见 `README.md`；设计细节见 `docs/superpowers/specs/`。

## 硬性规则（优先于一切默认习惯）

1. **严禁私自提交代码。** 未经用户在当前对话中**明确要求**（如「提交」「commit」「git commit」），禁止执行 `git commit`、`git push`，也禁止 `git add` 后自行提交。任务做完只改文件、说明变更即可；是否入库由用户决定。
2. 不要主动改 git config、force push、amend 已推送提交，除非用户明确要求。
3. **新增 / 变更功能必须先评估，再动手。** 用户提出新功能、改行为、扩范围时，**禁止**直接写代码或改 schema。先对照现有架构、`docs/superpowers/specs/`、本文件约束做需求评估，等用户确认方向后再进入设计 / 实现。

   评估输出至少包含：
   - **好的点**：目标是否清晰、边界是否合理、与现有能力/终局是否契合
   - **不合理 / 风险点**：范围过大、与 MVP 或架构约束冲突、协议/运行时耦合不当、运维或复杂度成本等
   - **建议**：推荐做法 + 必要时 1～2 个备选（含取舍）；
   - **待确认问题**：关键歧义问清后再实现

   用户明确说「按这个做 / 开始实现 / 不用再评估」后，才可进入实现；较大行为变更仍应先补/更新 `docs/superpowers/specs/`。

## 项目是什么

可嵌入任意 Web 宿主的**操作型智能体**：扫描页面 → 服务端决策 → 在页面上逐步执行（click / fill / hover 揭开等），并通过悬浮助手与用户对话。

与具体业务解耦；宿主只需引入 SDK **打包产物**并提供少量挂载参数。

## 仓库地图

```
Pantomime/
├── libs/
│   ├── agent-protocol/   # @pantomime/agent-protocol  共享类型（无运行时）
│   └── agent-sdk/        # @pantomime/agent-sdk       嵌入 Widget / 扫描 / 执行
├── packages/
│   ├── agent-server/     # @pantomime/agent-server    NestJS：Chat + 知识库 API
│   └── agent-console/    # @pantomime/agent-console   系统知识库管理台
├── db/init/              # PostgreSQL 初始化 SQL（权威 schema）
├── docs/superpowers/     # specs / plans
├── scripts/              # 冒烟与运维脚本
└── docker-compose.yml
```

| 包       | 改动时优先看                                                           |
| -------- | ---------------------------------------------------------------------- |
| protocol | `libs/agent-protocol/src/{snapshot,runtime,knowledge,graph}.ts`        |
| sdk      | `libs/agent-sdk/src/index.ts`、`mountAgentWidget.ts`、`AgentWidget.ts` |
| server   | `packages/agent-server/src/{runtime,knowledge,llm}/`                   |
| console  | `packages/agent-console/src/pages/`、`knowledgeApi.ts`                 |

**构建顺序（必须遵守）：** protocol → server → console → sdk（根目录 `pnpm build` 已按此顺序）。

## 环境与命令

- Node.js 20+、`pnpm@10.28.2`（见根 `packageManager`）
- 配置：`cp .env.example .env`，按需改 `DATABASE_URL` / `REDIS_URL` / `OPENAI_*`
- **`REDIS_URL` 必填**（跨页 checkpoint / 对话摘要缓存）；未配置或连不上则 server 启动失败
- **`OPENAI_API_KEY` 必填**；未配置则 server **启动失败**（决策依赖 LLM，无规则/剧本回退）

| 命令                           | 用途                                           |
| ------------------------------ | ---------------------------------------------- |
| `pnpm install`                 | 安装                                           |
| `pnpm build`                   | 全量有序构建                                   |
| `pnpm dev:server`              | Nest 热更新，默认 `:8787`                      |
| `pnpm start:server`            | 运行已构建的 `agent-server`（`node dist/main.js`） |
| `pnpm dev:console`             | 管理台 `:8788`（代理 `/v1`、`/health` 到 `:8787`） |
| `pnpm dev:sdk`                 | SDK watch 构建                                 |
| `pnpm dev:sdk-demo`            | SDK 演示页 `:8790`                             |
| `pnpm smoke:chat`              | `/v1/chat/sync` 冒烟（需 LLM + 已启动）        |
| `pnpm format`                  | Prettier 格式化源码与配置（不含 `.md` / `db/`） |
| `pnpm format:check`            | Prettier 格式检查                              |
| `docker compose up -d --build` | postgres + redis + server                      |

单包与验证说明：

- **单包构建**：`pnpm --filter @pantomime/<pkg> build`（`protocol` 用 `tsc`、`server` 用 `nest build`、`console` 为 `tsc --noEmit && vite build`、`sdk` 为 `vite build --config vite.lib.config.ts`）。
- **类型检查**：目前**仅 `@pantomime/agent-sdk` 提供 `typecheck` 脚本**（`pnpm --filter @pantomime/agent-sdk typecheck`）；`protocol` 与 `console` 的 `build` 已含 `tsc` 检查；`server` 如需单独检查可执行 `pnpm --filter @pantomime/agent-server exec tsc -p tsconfig.json --noEmit`。
- **测试运行器**：仓库**未配置** Jest / Vitest 等单元测试框架，也无 `test` 脚本；验证以 `build` / 类型检查、`pnpm smoke:chat`（`scripts/smoke-chat.mjs`）、`ts-node` 手工断言脚本（如 `pnpm --filter @pantomime/agent-server exec ts-node src/knowledge/normalize-chunk-extract.verify.ts`）和本地 demo 联调为主。

## 架构约束（必守）

1. **协议先行**  
   跨包契约只放在 `@pantomime/agent-protocol`。改 `PageSnapshot` / `RuntimeDecision` / `ChatRequest` 等先改 protocol，再 `pnpm --filter @pantomime/agent-protocol build`，再编译依赖方。

2. **SDK 对宿主零 React 依赖**
   - Vite 库构建内联 React；宿主引用 **`libs/agent-sdk/dist/agent-sdk.js`**。
   - **禁止**让宿主 alias 到 `libs/agent-sdk/src`（会强迫宿主装 React）。
   - Widget 用 Shadow DOM + 内联 CSS；`AgentWidget` 用 `createElement`（避免宿主 JSX 插件干扰）。

3. **观察—行动闭环**  
   扁平 `PageSnapshot` → `POST /v1/chat` → 单步 `act` → 再扫描。快照不够时服务端下发 `enrich`，SDK 深扫 regions 后重发。不要加业务同义词硬编码表。

4. **知识与运行分离**  
   Console 发布知识包（IA）；Runtime 用快照 +（可选）`iaNavPrior` 决策。**LLM 必选**；禁止依赖已删除的能力剧本（Manifest）。

5. **数据库**  
   Schema 以 `db/init/*.sql` 为准。`TYPEORM_SYNC` 默认 `false`；仅本地缺表调试可临时打开，不要当常规方案。  
   **严禁使用数据库外键（FOREIGN KEY / REFERENCES）**；表间关联用普通字段 + 索引，完整性与级联删除由业务层处理。

6. **Redis**  
   Checkpoint 与对话摘要缓存只走 Redis（`packages/agent-server/src/kv/`）。无进程内 Map 回退。

7. **MVP 不做**  
   向量 RAG、为 Server 再引入 Fastify/Hono、治理台/Widget 用 Vue（宿主可为 Vue，只挂 React 根）。  
   Console 侧**平台知识库 / IA 图谱**已在做（非 Runtime 知识图谱引擎）；**禁止**做成扁平「能力词云」。

8. **知识图谱方向（勿走偏）**  
   目标本体已锁定：**Platform → Module → Page → Feature**，模块间关系 + Page 路由（先弱 `hintedPath`，后 verified grounding）。  
   校验/分支规则、控件、基建 **不成节点**（写入所属节点 summary/evidence）。  
   大系统禁止「逐 Feature 人肉全量审」；自动审须可回源（quote + 文档）。  
   权威说明：`docs/superpowers/specs/2026-12-02-knowledge-ia-graph-direction.md`（纠偏 `2026-12-02-platform-knowledge-design.md`）。

## 运行时决策（节选）

| `decision.type`  | 含义                        |
| ---------------- | --------------------------- |
| `act`            | 执行一步页面操作 |
| `enrich`         | 客户端深扫后重发 |
| `answer` / `ask` | 回答或追问       |
| `done`           | 本轮结束         |
| `refuse`         | 拒绝执行         |

流式：`POST /v1/chat`（Widget）。同步/冒烟：`POST /v1/chat/sync`。

## 代码风格

- 仓库已配置 Prettier（`.prettierrc.json` / `.prettierignore`）与 `.editorconfig`，通过 `pnpm format` / `pnpm format:check` 维护源码与配置格式（不含 `.md`、`db/` 与构建产物）；未配置 ESLint / Biome（无 `lint` 脚本），静态检查以 TypeScript 编译约束为准。
- 全仓库使用 TypeScript `^5.8.2`、`strict: true`（`target: ES2022`）；优先 `interface`；具名导出；纯函数用 `function`。
- Server：NestJS 模块化（`*.module.ts` / `*.controller.ts` / `*.service.ts`），CommonJS + Decorators（`emitDecoratorMetadata` / `experimentalDecorators`）。
- Console：ESM + Vite + React（`.tsx`）+ Ant Design + UnoCSS；`tsconfig.json` 额外开启 `noUnusedLocals`、`noUnusedParameters`、`noFallthroughCasesInSwitch`（未用变量/参数会导致构建失败）。
- SDK：ESM + Vite 库构建（目标 `es2020`，内联 React 与 protocol）；Widget 使用 Shadow DOM + `createElement`，避免 JSX（`vite.lib.config.ts` 未启用 React JSX 插件）。
- 用户可见文案与日志可用中文；协议字段名用英文 camelCase（`platformId`、`featureId` 等）。
- 改动保持最小范围；不要顺手重构无关文件。

## 改哪里先想清楚

| 意图                          | 落点                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 新增/改决策类型或快照字段     | `libs/agent-protocol` → server + sdk                                                                                                                         |
| 扫描 / 执行 / 悬浮球交互      | `libs/agent-sdk`                                                                                                                                             |
| Chat 编排、LLM、enrich 启发式 | `packages/agent-server/src/{runtime,llm}`                                                                                                                    |
| 平台知识库 / IA 图谱          | 先读 `docs/superpowers/specs/2026-12-02-knowledge-ia-graph-direction.md`；协议 `knowledge.ts` → `packages/agent-server/src/knowledge/` + console 文档/图谱页 |
| 表结构                        | `db/init/*.sql`（并同步 Entity）                                                                                                                             |
| 行为设计说明                  | `docs/superpowers/specs/`（大改先补/更新 spec）                                                                                                              |

## 常见坑

- 改 protocol 后忘记先 build protocol，server 仍引用旧 `dist`。
- 改 SDK 后宿主未硬刷新，或仍指向旧 dist。
- Compose 内 `DATABASE_URL` 用主机名 `postgres`；本地直连勿混用。
- 部分 OpenAI 兼容代理不支持 `json_object` → `OPENAI_JSON_MODE=false`。
- README 若仍写 `agent-mapping`，以当前 workspace（`agent-console` + `agent-server`）为准。

## 完成前自检

- [ ] 新增/变更功能已先做需求评估并得到用户确认（非纯修 bug / 非用户已授权直接实现）
- [ ] 涉及协议时已按顺序构建
- [ ] 相关包 `build` 通过（改 SDK 时同步跑 `pnpm --filter @pantomime/agent-sdk typecheck`；改 server 可按需跑 `tsc -p tsconfig.json --noEmit`）
- [ ] 涉及源码改动时已按需检查格式（`pnpm format:check`）
- [ ] 触及 Chat/发布路径时跑过对应 smoke；触及知识抽取归一化逻辑时可跑 `normalize-chunk-extract.verify.ts`
- [ ] 未把密钥写入仓库；未改无关文件
- [ ] **未**在用户未要求时执行 git commit / push
- [ ] 较大行为变更有对应 docs/spec 更新（如适用）
