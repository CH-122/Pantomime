import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AgentEmbedOptions } from '@pantomime/agent-protocol';
import { Z_WIDGET_HOST } from '../cursor/zLayers';
import {
  AgentWidget,
  type AgentWidgetProps,
  type WidgetPosition,
} from './AgentWidget';
import widgetCss from './styles.css?inline';

export interface MountedAgentWidget {
  unmount: () => void;
}

export type MountAgentWidgetOptions = AgentEmbedOptions & {
  defaultOpen?: boolean;
  draggable?: boolean;
  persistPosition?: boolean;
  position?: WidgetPosition;
};

/**
 * 在任意宿主 DOM 节点挂载操作助手。
 * 使用 Shadow DOM + 内联 CSS，隔离宿主全局样式；宿主无需单独引 CSS、无需 React。
 */
export function mountAgentWidget(
  el: HTMLElement,
  options: MountAgentWidgetOptions,
): MountedAgentWidget {
  Object.assign(el.style, {
    position: 'fixed',
    right: '0',
    bottom: '0',
    width: '0',
    height: '0',
    overflow: 'visible',
    zIndex: Z_WIDGET_HOST,
    pointerEvents: 'none',
  });

  const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
  // 清空旧内容（热更新 / 重复挂载）
  shadow.replaceChildren();

  const style = document.createElement('style');
  style.textContent = widgetCss;
  shadow.appendChild(style);

  const mountPoint = document.createElement('div');
  mountPoint.setAttribute('data-agent-shadow-root', 'true');
  // 让 shadow 内面板可点（宿主 el 是 pointer-events:none）
  mountPoint.style.pointerEvents = 'auto';
  shadow.appendChild(mountPoint);

  const root: Root = createRoot(mountPoint);
  root.render(
    createElement(AgentWidget, options as AgentWidgetProps),
  );

  return {
    unmount: () => {
      root.unmount();
      shadow.replaceChildren();
    },
  };
}
