# @pantomime/agent-sdk

嵌入任意宿主（Vue / 原生页面）的操作助手。

## 宿主接入（尽量零依赖）

SDK **已打包 React**，并用 **Shadow DOM + 内联 CSS** 隔离宿主样式。  
宿主**不必**安装 `react`，也**不必**单独引入 CSS。

```ts
import { mountAgentWidget } from '@pantomime/agent-sdk'

const handle = mountAgentWidget(document.getElementById('agent')!, {
  platformId: 'pantomime',
  apiBaseUrl: 'http://127.0.0.1:8787',
  // sessionId: '...',         // 跨页/跨域续跑；也可 URL ?pantomime_session=
  // resumeHandoff: true,      // 挂载时自动恢复未完成闭环
  // focusFrame: true,         // 鼠标模拟操作时全视口彩色描边（问答不显示）
  // defaultOpen: false,       // 默认收起
  // draggable: true,          // false 固定 FAB
  // persistPosition: true,    // 记住拖动位置
})
```

跨页衔接详见 `docs/superpowers/specs/2026-11-30-session-handoff-design.md`；跨域跳转可用 `appendHandoffParam(url, sessionId)`。


本地联调前先构建产物：

```bash
pnpm --filter @pantomime/agent-sdk build
# 或监听：pnpm dev:sdk
```

产物：`dist/agent-sdk.js`（含样式字符串）。
