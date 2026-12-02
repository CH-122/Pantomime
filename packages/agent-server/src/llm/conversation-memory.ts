import type { ConversationTurn } from '@pantomime/agent-protocol';

const RECENT_MAX = 6;
const TOTAL_CHAR_BUDGET = 1800;
const OLDER_LLM_THRESHOLD = 800;
const PER_TURN_MAX = 280;

export interface CompactConversation {
  summary?: string;
  recent: ConversationTurn[];
}

/** Redis 中对话摘要缓存载荷；fingerprint 对不上则丢弃 */
export interface CachedConversationSummary {
  v: 1;
  fingerprint: string;
  summary: string;
}

export interface CompactConversationOptions {
  /** 更早内容过长时可选 LLM 摘要；失败由调用方忽略并回退抽取式 */
  summarize?: (olderText: string) => Promise<string>;
  /**
   * 已校验指纹的缓存摘要。调用方须保证 fingerprint 与当前 older 一致；
   * 不一致时不要传入。
   */
  cachedSummary?: string | null;
  /** 新产生 LLM 摘要时回调（含 fingerprint），便于写回缓存 */
  onSummary?: (
    summary: string,
    fingerprint: string,
  ) => Promise<void> | void;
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
    // 无对话时不沿用旧摘要，避免换话题后空请求仍带着旧目标
    return { recent: [] };
  }

  const recent = normalized.slice(-RECENT_MAX);
  const older = normalized.slice(0, Math.max(0, normalized.length - RECENT_MAX));
  const fingerprint = olderTurnsFingerprint(older);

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
            await options.onSummary?.(summary, fingerprint);
          }
        } catch {
          // 保持抽取式
        }
      }
    }
  }

  return fitBudget({ summary, recent });
}

/**
 * 供 intent/act/stream 拼进 payload 的对话文本（非 JSON 数组）。
 * 例：
 *   summary: ...
 *   user: ...
 *   assistant: ...
 */
export function conversationBlock(
  compact: CompactConversation,
): string | undefined {
  if (!compact.summary && compact.recent.length === 0) return undefined;
  const lines: string[] = [];
  if (compact.summary) {
    lines.push(`summary: ${compact.summary}`);
  }
  for (const t of compact.recent) {
    lines.push(`${t.role}: ${t.content}`);
  }
  return lines.length ? lines.join('\n') : undefined;
}

/** 操作闭环中（已有 turn/history）可不带对话，避免与 loop 重复 */
export function isActLoopRequest(request: {
  context?: { loop?: { turn?: number; history?: unknown[] } };
}): boolean {
  const turn = request.context?.loop?.turn ?? 0;
  const historyLen = request.context?.loop?.history?.length ?? 0;
  return turn > 0 || historyLen > 0;
}

/** 当前请求「更早段」指纹；与缓存比对决定是否复用摘要 */
export function conversationOlderFingerprint(
  turns: ConversationTurn[] | undefined,
): string | null {
  const normalized = normalizeTurns(turns);
  if (normalized.length <= RECENT_MAX) return null;
  const older = normalized.slice(0, normalized.length - RECENT_MAX);
  return olderTurnsFingerprint(older);
}

export function parseCachedConversationSummary(
  raw: string | null | undefined,
): CachedConversationSummary | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedConversationSummary>;
    if (
      parsed?.v === 1 &&
      typeof parsed.fingerprint === 'string' &&
      parsed.fingerprint &&
      typeof parsed.summary === 'string' &&
      parsed.summary.trim()
    ) {
      return {
        v: 1,
        fingerprint: parsed.fingerprint,
        summary: parsed.summary.trim(),
      };
    }
  } catch {
    // 兼容旧版纯文本摘要：无法校验指纹，一律视为失效
  }
  return null;
}

export function serializeCachedConversationSummary(
  fingerprint: string,
  summary: string,
): string {
  const payload: CachedConversationSummary = {
    v: 1,
    fingerprint,
    summary,
  };
  return JSON.stringify(payload);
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

function olderTurnsFingerprint(older: ConversationTurn[]): string {
  const raw = older.map((t) => `${t.role}:${t.content}`).join('\n');
  return simpleHash(raw);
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

function simpleHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}
