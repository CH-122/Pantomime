import type { ConnectedSystem } from '../data/mockSystems';
import { PlaceholderPage } from './PlaceholderPage';

export function RequirementsPage({ system }: { system: ConnectedSystem }) {
  return (
    <PlaceholderPage
      system={system}
      title="需求文档"
      purpose={`归档 ${system.name} 的需求说明与验收要点。`}
      agentRole="运行时可将本系统需求片段作为校对上下文，纠正 Agent 对业务意图的误判。"
    />
  );
}
