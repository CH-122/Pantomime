import { createContext, useContext, useMemo, type ReactNode } from 'react';
import {
  MOCK_SYSTEMS,
  type ConnectedSystem,
} from '../data/mockSystems';

interface SystemContextValue {
  /** 已对接的全部系统（可同时存在多个） */
  systems: ConnectedSystem[];
  getSystem: (id: string) => ConnectedSystem | undefined;
}

const SystemContext = createContext<SystemContextValue | null>(null);

export function SystemProvider({ children }: { children: ReactNode }) {
  const value = useMemo(
    () => ({
      systems: MOCK_SYSTEMS,
      getSystem: (id: string) => MOCK_SYSTEMS.find((s) => s.id === id),
    }),
    [],
  );

  return (
    <SystemContext.Provider value={value}>{children}</SystemContext.Provider>
  );
}

export function useSystemContext(): SystemContextValue {
  const ctx = useContext(SystemContext);
  if (!ctx) {
    throw new Error('useSystemContext must be used within SystemProvider');
  }
  return ctx;
}
