import { mountAgentWidget } from '../src/index';

const logEl = document.getElementById('log')!;
const routeEl = document.getElementById('route')!;
const panel = document.getElementById('join-panel')!;
const codeInput = document.getElementById('code') as HTMLInputElement;

function log(message: string) {
  logEl.textContent = `${new Date().toLocaleTimeString()} ${message}\n${logEl.textContent ?? ''}`;
}

document.getElementById('join-open')?.addEventListener('click', () => {
  panel.hidden = false;
  log('宿主：打开加入课程面板');
});

document.getElementById('join-submit')?.addEventListener('click', () => {
  log(`宿主：提交班级码 = ${codeInput.value || '(空)'}`);
});

const root = document.getElementById('agent-root')!;
mountAgentWidget(root, {
  platformId: 'pantomime',
  apiBaseUrl: '',
  routerPush: (route) => {
    routeEl.textContent = `当前路由：${route}`;
    log(`宿主：导航到 ${route}`);
  },
});
