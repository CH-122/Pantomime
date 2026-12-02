import { Link, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { SystemProvider, useSystemContext } from './context/SystemContext';
import { Shell } from './layout/Shell';
import {
  isSystemSection,
  systemsPath,
  type SystemSection,
} from './navigation';
import { SystemsPage } from './pages/SystemsPage';
import { SystemOverviewPage } from './pages/SystemOverviewPage';
import { RequirementsPage } from './pages/RequirementsPage';
import { CodePage } from './pages/CodePage';
import { RelationsPage } from './pages/RelationsPage';
import { GraphPage } from './pages/GraphPage';
import { ManifestPage } from './pages/ManifestPage';

function SystemSectionPage() {
  const { systemId = '', section = 'overview' } = useParams();
  const { getSystem } = useSystemContext();
  const system = getSystem(systemId);

  if (!system) {
    return (
      <Shell activeSystem={null} section={null}>
        <div className="w-full">
          <h1 className="text-24px font-600 m-0 mb-8px">未找到系统</h1>
          <p className="text-muted">
            没有 id 为 <code>{systemId}</code> 的对接系统。
          </p>
          <Link to={systemsPath()}>返回系统列表</Link>
        </div>
      </Shell>
    );
  }

  if (!isSystemSection(section)) {
    return <Navigate to={`/systems/${encodeURIComponent(systemId)}/overview`} replace />;
  }

  const activeSection = section as SystemSection;

  let page;
  switch (activeSection) {
    case 'overview':
      page = <SystemOverviewPage system={system} />;
      break;
    case 'requirements':
      page = <RequirementsPage system={system} />;
      break;
    case 'code':
      page = <CodePage system={system} />;
      break;
    case 'relations':
      page = <RelationsPage system={system} />;
      break;
    case 'graph':
      page = <GraphPage system={system} />;
      break;
    case 'manifest':
      page = <ManifestPage system={system} />;
      break;
  }

  return (
    <Shell activeSystem={system} section={activeSection}>
      {page}
    </Shell>
  );
}

function SystemsListRoute() {
  return (
    <Shell activeSystem={null} section={null}>
      <SystemsPage />
    </Shell>
  );
}

function ConsoleRoutes() {
  return (
    <Routes>
      <Route path="/" element={<SystemsListRoute />} />
      <Route path="/systems" element={<Navigate to="/" replace />} />
      <Route
        path="/systems/:systemId"
        element={<Navigate to="overview" replace />}
      />
      <Route path="/systems/:systemId/:section" element={<SystemSectionPage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export function App() {
  return (
    <SystemProvider>
      <ConsoleRoutes />
    </SystemProvider>
  );
}
