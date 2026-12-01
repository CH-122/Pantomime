import type { ConversationTurn } from '@pantomime/agent-protocol';

const RECENT_MAX = 6;
const TOTAL_CHAR_BUDGET = 1800;
const OLDER_LLM_THRESHOLD = 800;
const PER_TURN_MAX = 280;

export interface CompactConversation {
  summary?: string;
  recent: ConversationTurn[];
}

export interface CompactConversationOptions {
  /** 更早内容过长时可选 LLM 摘要；失败由调用方忽略并回退抽取式 */
  summarize?: (olderText: string) => Promise<string>;
  /** 会话级缓存摘要（如 Redis）；命中则跳过 LLM 摘要 */
  cachedSummary?: string | null;
  /** 新产生 LLM 摘要时回调，便于写回缓存 */
  onSummary?: (summary: string) => Promise<void> | void;
}

/**
 * 将近轮对话压成「可选摘要 + 近期原文」，控制 prompt token。
 * 输入应为「当前 message 之前」的 user/assistant 轮次。
 */
export async function compactConversation(
  turns: ConversationTurn[] | undefined,
  options?: CompactConversationOptions,
): Promise<CompactConversation> {
  const normalized = normalizeTurns(turns);
  if (!normalized.length) {
    const cached = options?.cachedSummary?.trim();
    return cached ? fitBudget({ summary: cached, recent: [] }) : { recent: [] };
  }

  const recent = normalized.slice(-RECENT_MAX);
  const older = normalized.slice(0, Math.max(0, normalized.length - RECENT_MAX));

  let summary: string | undefined;
  if (older.length) {
    const extractive = extractiveSummary(older);
    const cached = options?.cachedSummary?.trim();
    if (cached) {
      summary = clip(cached, OLDER_LLM_THRESHOLD);
    } else {
      summary = extractive;
      if (summary.length > OLDER_LLM_THRESHOLD && options?.summarize) {
        try {
          const llmSummary = (await options.summarize(summary)).trim();
          if (llmSummary) {
            summary = clip(llmSummary, OLDER_LLM_THRESHOLD);
            await options.onSummary?.(summary);
          }
        } catch {
          // 保持抽取式
        }
      }
    }
  }

  return fitBudget({ summary, recent });
}

/** 供 intent/act/stream 拼进 payload 的对话块 */
export function conversationBlock(
  compact: CompactConversation,
): Record<string, unknown> | undefined {
  if (!compact.summary && compact.recent.length === 0) return undefined;
  const block: Record<string, unknown> = {};
  if (compact.summary) block.summary = compact.summary;
  if (compact.recent.length) block.recent = compact.recent;
  return block;
}

function normalizeTurns(
  turns: ConversationTurn[] | undefined,
): ConversationTurn[] {
  if (!turns?.length) return [];
  const out: ConversationTurn[] = [];
  for (const t of turns) {
    if (!t || (t.role !== 'user' && t.role !== 'assistant')) continue;
    const content = clip(String(t.content || '').trim(), PER_TURN_MAX);
    if (!content) continue;
    out.push({ role: t.role, content });
  }
  return out;
}

function extractiveSummary(older: ConversationTurn[]): string {
  return older
    .map((t) => `${t.role}: ${clip(t.content, 120)}`)
    .join('\n');
}

function fitBudget(compact: CompactConversation): CompactConversation {
  let summary = compact.summary;
  let recent = [...compact.recent];

  while (measure(summary, recent) > TOTAL_CHAR_BUDGET && recent.length > 2) {
    recent = recent.slice(1);
  }

  while (
    summary &&
    measure(summary, recent) > TOTAL_CHAR_BUDGET &&
    summary.length > 80
  ) {
    summary = clip(summary, Math.floor(summary.length * 0.7));
  }

  if (measure(summary, recent) > TOTAL_CHAR_BUDGET) {
    recent = recent.slice(-2).map((t) => ({
      ...t,
      content: clip(t.content, 100),
    }));
    if (summary) summary = clip(summary, 200);
  }

  return { summary, recent };
}

function measure(
  summary: string | undefined,
  recent: ConversationTurn[],
): number {
  const recentChars = recent.reduce((n, t) => n + t.content.length + 8, 0);
  return (summary?.length ?? 0) + recentChars;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}
