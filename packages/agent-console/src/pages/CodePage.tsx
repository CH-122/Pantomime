import type { ConnectedSystem } from '../context/SystemContext';
import { PlaceholderPage } from './PlaceholderPage';

export function CodePage({ system }: { system: ConnectedSystem }) {
  return (
    <PlaceholderPage
      system={system}
      title="代码"
      purpose={`上传或关联 ${system.name} 的代码仓库 / 片段，供结构索引。`}
      agentRole="后续可从本系统代码抽出页面与控件线索，辅助探索与能力剧本校对。"
    />
  );
}
