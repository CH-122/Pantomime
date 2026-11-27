import { mountAgentWidget } from '../src/index';

const logEl = document.getElementById('log')!;
const routeEl = document.getElementById('route')!;
const codeInput = document.querySelector<HTMLInputElement>(
  '[data-agent-id="join-course-code-input"]',
)!;

function log(message: string) {
  logEl.textContent = `${new Date().toLocaleTimeString()} ${message}\n${logEl.textContent ?? ''}`;
}

document
  .querySelector('[data-agent-id="join-course-btn"]')
  ?.addEventListener('click', () => log('宿主：点击了「加入课程」'));

document
  .querySelector('[data-agent-id="join-course-submit"]')
  ?.addEventListener('click', () =>
    log(`宿主：提交班级码 = ${codeInput.value || '(空)'}`),
  );

const root = document.getElementById('agent-root')!;
mountAgentWidget(root, {
  platformId: 'athena',
  // 走 vite 代理到本地 agent-server
  apiBaseUrl: '',
  routerPush: (route) => {
    routeEl.textContent = `当前路由：${route}`;
    log(`宿主：导航到 ${route}`);
  },
});
