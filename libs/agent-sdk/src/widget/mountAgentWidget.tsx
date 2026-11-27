import { createRoot, Root } from 'react-dom/client';
import type { AgentEmbedOptions } from '@athena/agent-protocol';
import { AgentWidget } from './AgentWidget';

export interface MountedAgentWidget {
  unmount: () => void;
}

/**
 * 在任意宿主 DOM 节点挂载操作助手。
 * Vue / 原生页面均可：提供容器 + options 即可。
 */
export function mountAgentWidget(
  el: HTMLElement,
  options: AgentEmbedOptions & { defaultOpen?: boolean },
): MountedAgentWidget {
  const root: Root = createRoot(el);
  root.render(<AgentWidget {...options} />);
  return {
    unmount: () => {
      root.unmount();
    },
  };
}
