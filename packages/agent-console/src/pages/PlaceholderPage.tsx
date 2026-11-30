import type { ConnectedSystem } from '../data/mockSystems';

interface PlaceholderPageProps {
  system: ConnectedSystem;
  title: string;
  purpose: string;
  agentRole: string;
}

/** 某系统下未实现模块的统一占位 */
export function PlaceholderPage({
  system,
  title,
  purpose,
  agentRole,
}: PlaceholderPageProps) {
  return (
    <div className="page-stub">
      <h1>
        {title}
        <span className="badge">{system.name}</span>
      </h1>
      <p className="page-stub-lead">{purpose}</p>
      <div className="page-stub-card">
        <span className="badge">即将推出</span>
        <p>
          <strong>与 Agent 决策的关系：</strong>
          {agentRole}
        </p>
      </div>
    </div>
  );
}
