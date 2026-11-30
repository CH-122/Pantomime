import type { ConnectedSystem } from '../data/mockSystems';
import { SYSTEM_SECTION_NAV, type SystemSection } from '../navigation';

interface SystemOverviewPageProps {
  system: ConnectedSystem;
  onOpenSection: (section: SystemSection) => void;
}

export function SystemOverviewPage({
  system,
  onOpenSection,
}: SystemOverviewPageProps) {
  const modules = SYSTEM_SECTION_NAV.filter((s) => s.id !== 'overview');

  return (
    <div className="page-overview">
      <header className="page-header">
        <h1>{system.name}</h1>
        <p>
          platformId <code>{system.id}</code>
          {system.baseUrl ? (
            <>
              {' '}
              · <code>{system.baseUrl}</code>
            </>
          ) : null}
        </p>
        <p className="page-stub-lead">{system.description}</p>
      </header>

      <div className="overview-modules">
        {modules.map((mod) => (
          <button
            key={mod.id}
            type="button"
            className="overview-module"
            onClick={() => onOpenSection(mod.id)}
          >
            <strong>{mod.label}</strong>
            {mod.soon ? (
              <span className="console-nav-soon">即将推出</span>
            ) : (
              <span className="badge">可用</span>
            )}
            <p>属于本系统的知识模块，与其它已对接系统相互独立。</p>
          </button>
        ))}
      </div>
    </div>
  );
}
