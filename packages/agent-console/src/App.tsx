import { Link, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { SystemProvider, useSystemContext } from './context/SystemContext';
import { Shell } from './layout/Shell';
import { isSystemSection, systemsPath, type SystemSection } from './navigation';
import { SystemsPage } from './pages/SystemsPage';
import { SystemOverviewPage } from './pages/SystemOverviewPage';
import { RequirementsPage } from './pages/RequirementsPage';
import { DocumentPreviewPage } from './pages/DocumentPreviewPage';
import { CodePage } from './pages/CodePage';
import { GraphPage } from './pages/GraphPage';
import { AdvancedPage } from './pages/AdvancedPage';
import { TracePage } from './pages/TracePage';

function NotFoundSystem({ systemId }: { systemId: string }) {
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

function DocumentPreviewRoute() {
  const { systemId = '' } = useParams();
  const { getSystem, loading } = useSystemContext();
  const system = getSystem(systemId);

  if (loading && !system) {
    return (
      <Shell activeSystem={null} section="requirements">
        <div className="p-24px text-muted">加载中…</div>
      </Shell>
    );
  }

  if (!system) return <NotFoundSystem systemId={systemId} />;

  return (
    <Shell activeSystem={system} section="requirements">
      <DocumentPreviewPage />
    </Shell>
  );
}

function SystemSectionPage() {
  const { systemId = '', section = 'overview' } = useParams();
  const { getSystem, loading } = useSystemContext();
  const system = getSystem(systemId);

  if (loading && !system) {
    return (
      <Shell activeSystem={null} section={null}>
        <div className="p-24px text-muted">加载中…</div>
      </Shell>
    );
  }

  if (!system) return <NotFoundSystem systemId={systemId} />;

  // 旧「关系」书签 → 图谱；旧「能力剧本」→ 概览
  if (section === 'relations') {
    return (
      <Navigate to={`/systems/${encodeURIComponent(systemId)}/graph`} replace />
    );
  }
  if (section === 'manifest') {
    return (
      <Navigate
        to={`/systems/${encodeURIComponent(systemId)}/overview`}
        replace
      />
    );
  }

  if (!isSystemSection(section)) {
    return (
      <Navigate
        to={`/systems/${encodeURIComponent(systemId)}/overview`}
        replace
      />
    );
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
    case 'graph':
      page = <GraphPage system={system} />;
      break;
    case 'advanced':
      page = <AdvancedPage system={system} />;
      break;
    case 'traces':
      page = <TracePage system={system} />;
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
      <Route
        path="/systems/:systemId/requirements/documents/:documentId"
        element={<DocumentPreviewRoute />}
      />
      <Route
        path="/systems/:systemId/:section"
        element={<SystemSectionPage />}
      />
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
