import { useState } from 'react';
import type { ConnectedSystem } from './data/mockSystems';
import { SystemProvider, useSystemContext } from './context/SystemContext';
import { Shell } from './layout/Shell';
import type { ConsoleView, SystemSection } from './navigation';
import { SystemsPage } from './pages/SystemsPage';
import { SystemOverviewPage } from './pages/SystemOverviewPage';
import { RequirementsPage } from './pages/RequirementsPage';
import { CodePage } from './pages/CodePage';
import { RelationsPage } from './pages/RelationsPage';
import { GraphPage } from './pages/GraphPage';
import { ManifestPage } from './pages/ManifestPage';

function renderSystemSection(
  section: SystemSection,
  system: ConnectedSystem,
  onOpenSection: (section: SystemSection) => void,
) {
  switch (section) {
    case 'overview':
      return (
        <SystemOverviewPage system={system} onOpenSection={onOpenSection} />
      );
    case 'requirements':
      return <RequirementsPage system={system} />;
    case 'code':
      return <CodePage system={system} />;
    case 'relations':
      return <RelationsPage system={system} />;
    case 'graph':
      return <GraphPage system={system} />;
    case 'manifest':
      return <ManifestPage system={system} />;
  }
}

function ConsoleApp() {
  const { getSystem } = useSystemContext();
  const [view, setView] = useState<ConsoleView>({ kind: 'systems' });

  const activeSystem =
    view.kind === 'system' ? getSystem(view.systemId) ?? null : null;

  function openSystem(systemId: string) {
    setView({ kind: 'system', systemId, section: 'overview' });
  }

  function backToSystems() {
    setView({ kind: 'systems' });
  }

  function openSection(section: SystemSection) {
    if (view.kind !== 'system') return;
    setView({ kind: 'system', systemId: view.systemId, section });
  }

  let page = <SystemsPage onOpenSystem={openSystem} />;
  if (view.kind === 'system') {
    const system = getSystem(view.systemId);
    if (system) {
      page = renderSystemSection(view.section, system, openSection);
    }
  }

  return (
    <Shell
      view={view}
      activeSystem={activeSystem}
      onBackToSystems={backToSystems}
      onOpenSection={openSection}
    >
      {page}
    </Shell>
  );
}

export function App() {
  return (
    <SystemProvider>
      <ConsoleApp />
    </SystemProvider>
  );
}
