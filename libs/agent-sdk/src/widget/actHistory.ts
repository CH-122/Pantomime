import type {
  ActHistoryEntry,
  ActResultStatus,
  AgentAct,
} from '@pantomime/agent-protocol';

export function historyIssued(act: AgentAct): ActHistoryEntry {
  return { act, ok: true, status: 'issued' };
}

export function historyObserved(act: AgentAct): ActHistoryEntry {
  return { act, ok: true, status: 'observed' };
}

export function historyFailed(act: AgentAct): ActHistoryEntry {
  return { act, ok: false, status: 'failed' };
}

export function statusFromEntry(
  entry: ActHistoryEntry | undefined,
): ActResultStatus | undefined {
  if (!entry) return undefined;
  if (entry.status) return entry.status;
  return entry.ok ? 'observed' : 'failed';
}

/** fill/click/hover/navigate/hostInvoke 后禁止复用旧快照 */
export function actInvalidatesSnapshotReuse(act: AgentAct): boolean {
  return (
    act.action === 'fill' ||
    act.action === 'click' ||
    act.action === 'hover' ||
    act.action === 'navigate' ||
    act.action === 'hostInvoke'
  );
}
