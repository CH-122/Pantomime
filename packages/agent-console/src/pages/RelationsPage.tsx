import type { ConnectedSystem } from '../data/mockSystems';
import { PlaceholderPage } from './PlaceholderPage';

export function RelationsPage({ system }: { system: ConnectedSystem }) {
  return (
    <PlaceholderPage
      system={system}
      title="关系"
      purpose={`维护 ${system.name} 的路由关系、功能关系等结构化边。`}
      agentRole="为本系统导航与多步任务提供显式拓扑，减少纯快照探索的盲目跳转。"
    />
  );
}
