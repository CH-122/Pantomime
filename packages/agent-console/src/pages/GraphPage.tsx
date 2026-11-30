import type { ConnectedSystem } from '../data/mockSystems';
import { PlaceholderPage } from './PlaceholderPage';

export function GraphPage({ system }: { system: ConnectedSystem }) {
  return (
    <PlaceholderPage
      system={system}
      title="图谱"
      purpose={`可视化 ${system.name} 的功能 / 路由关系。`}
      agentRole="便于人工校对本系统知识库边，并为后续检索增强留出展示入口。"
    />
  );
}
