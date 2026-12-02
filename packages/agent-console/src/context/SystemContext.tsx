import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { ConnectedPlatform } from '@pantomime/agent-protocol';
import { listPlatforms } from '../platformApi';

/** 与协议 ConnectedPlatform 对齐；兼容旧 ConnectedSystem 用法 */
export type ConnectedSystem = ConnectedPlatform;

interface SystemContextValue {
  systems: ConnectedSystem[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  getSystem: (id: string) => ConnectedSystem | undefined;
}

const SystemContext = createContext<SystemContextValue | null>(null);

export function SystemProvider({ children }: { children: ReactNode }) {
  const [systems, setSystems] = useState<ConnectedSystem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const rows = await listPlatforms();
      setSystems(rows);
    } catch (err) {
      setSystems([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(
    () => ({
      systems,
      loading,
      error,
      refresh,
      getSystem: (id: string) => systems.find((s) => s.id === id),
    }),
    [systems, loading, error, refresh],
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
