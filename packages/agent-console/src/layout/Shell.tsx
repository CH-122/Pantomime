import type { ReactNode } from 'react';
import {
  SYSTEM_SECTION_NAV,
  type ConsoleView,
  type SystemSection,
} from '../navigation';
import type { ConnectedSystem } from '../data/mockSystems';

interface ShellProps {
  view: ConsoleView;
  activeSystem: ConnectedSystem | null;
  onBackToSystems: () => void;
  onOpenSection: (section: SystemSection) => void;
  children: ReactNode;
}

export function Shell({
  view,
  activeSystem,
  onBackToSystems,
  onOpenSection,
  children,
}: ShellProps) {
  const inSystem = view.kind === 'system' && activeSystem;

  return (
    <div className={`console${inSystem ? ' console--with-nav' : ' console--list'}`}>
      <header className="console-topbar">
        <div className="console-brand">
          <span className="console-mark" aria-hidden />
          <div>
            <strong>Pantomime Console</strong>
            <span className="console-brand-sub">系统知识库</span>
          </div>
        </div>
        {inSystem ? (
          <div className="console-breadcrumb" aria-label="面包屑">
            <button type="button" className="linkish" onClick={onBackToSystems}>
              对接系统
            </button>
            <span className="console-breadcrumb-sep">/</span>
            <span className="console-breadcrumb-current">
              {activeSystem.name}
              <code>{activeSystem.id}</code>
            </span>
          </div>
        ) : (
          <div className="console-top-hint">可同时对接多个系统</div>
        )}
      </header>

      <div className="console-body">
        {inSystem ? (
          <aside className="console-sidebar">
            <button
              type="button"
              className="console-back"
              onClick={onBackToSystems}
            >
              ← 全部系统
            </button>
            <div className="console-nav-group-label">{activeSystem.name}</div>
            <nav className="console-nav" aria-label="系统模块">
              {SYSTEM_SECTION_NAV.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`console-nav-item${
                    view.kind === 'system' && view.section === item.id
                      ? ' active'
                      : ''
                  }`}
                  onClick={() => onOpenSection(item.id)}
                >
                  <span>{item.label}</span>
                  {item.soon ? (
                    <span className="console-nav-soon">即将推出</span>
                  ) : null}
                </button>
              ))}
            </nav>
          </aside>
        ) : null}

        <div className="console-main">{children}</div>
      </div>
    </div>
  );
}
