import type { ConnectedSystem } from '../data/mockSystems';
import { useSystemContext } from '../context/SystemContext';

interface SystemsPageProps {
  onOpenSystem: (systemId: string) => void;
}

export function SystemsPage({ onOpenSystem }: SystemsPageProps) {
  const { systems } = useSystemContext();

  return (
    <div className="page-systems">
      <header className="page-header">
        <h1>对接系统</h1>
        <p>
          Agent 可同时对接多个宿主系统；进入某一系统后，再管理其需求、代码、关系与图谱等知识资产。
        </p>
      </header>

      <div className="system-list">
        {systems.map((sys) => (
          <SystemCard
            key={sys.id}
            system={sys}
            onOpen={() => onOpenSystem(sys.id)}
          />
        ))}
      </div>
    </div>
  );
}

function SystemCard({
  system,
  onOpen,
}: {
  system: ConnectedSystem;
  onOpen: () => void;
}) {
  return (
    <button type="button" className="system-card" onClick={onOpen}>
      <div className="system-card-head">
        <strong>{system.name}</strong>
        <span className="badge">进入</span>
      </div>
      <code>{system.id}</code>
      {system.baseUrl ? (
        <div className="system-meta">{system.baseUrl}</div>
      ) : null}
      <p>{system.description}</p>
    </button>
  );
}
