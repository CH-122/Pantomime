import { Logger } from '@nestjs/common';
import type {
  KnowledgeChunk,
  KnowledgeGraphDraft,
  KnowledgeGraphNode,
} from '@pantomime/agent-protocol';
import type { OpenAiClient } from '../llm/openai.client';
import { normalizeEvidenceText, quoteMatchesChunk } from './auto-review';

const logger = new Logger('AgentReview');

function nodeNeedsEvidence(
  node: KnowledgeGraphNode,
  chunksById: Map<string, KnowledgeChunk>,
): boolean {
  if (node.reviewStatus !== 'pending' || node.priority === 'P0') return false;
  const evidence = node.evidence ?? [];
  for (const e of evidence) {
    const q = (e.quote ?? '').trim();
    if (q.length >= 4) {
      const c = chunksById.get(e.chunkId);
      if (c && quoteMatchesChunk(q, c.text)) return false;
      for (const chunk of chunksById.values()) {
        if (quoteMatchesChunk(q, chunk.text)) return false;
      }
    }
  }
  return true;
}

function candidateChunksForNode(
  node: KnowledgeGraphNode,
  chunksById: Map<string, KnowledgeChunk>,
): KnowledgeChunk[] {
  const sourceIds = new Set(node.sourceDocumentIds ?? []);
  const titleKey = normalizeEvidenceText(node.title);
  const scored: Array<{ c: KnowledgeChunk; score: number }> = [];

  for (const c of chunksById.values()) {
    if (sourceIds.size > 0 && !sourceIds.has(c.documentId)) continue;
    let score = 0;
    const nt = normalizeEvidenceText(c.text);
    if (titleKey.length >= 2 && nt.includes(titleKey)) score += 10;
    for (const token of node.title
      .split(/[\s/|｜、，,]+/)
      .filter((t) => t.length >= 2)) {
      if (c.text.includes(token)) score += 2;
    }
    if (node.summary) {
      const s = normalizeEvidenceText(node.summary).slice(0, 40);
      if (s.length >= 4 && nt.includes(s)) score += 3;
    }
    if (score > 0) scored.push({ c, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 4).map((s) => s.c);
}

function excerptAround(text: string, needle: string, radius = 48): string {
  const idx = text.indexOf(needle);
  if (idx < 0) {
    return text.slice(0, 120).trim();
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + needle.length + radius);
  return text.slice(start, end).trim();
}

/** 规则回源：用标题/关键词在原文 chunk 中截取摘录 */
export function enrichEvidenceBySearch(
  draft: KnowledgeGraphDraft,
  chunksById: Map<string, KnowledgeChunk>,
): KnowledgeGraphDraft {
  const nodes = draft.graph.nodes.map((n) => {
    if (!nodeNeedsEvidence(n, chunksById)) return n;
    const candidates = candidateChunksForNode(n, chunksById);
    if (candidates.length === 0) return n;

    const title = n.title.trim();
    for (const c of candidates) {
      if (
        c.text.includes(title) ||
        normalizeEvidenceText(c.text).includes(normalizeEvidenceText(title))
      ) {
        const quote = excerptAround(c.text, title);
        if (quote.length < 4) continue;
        return {
          ...n,
          evidence: [...(n.evidence ?? []), { chunkId: c.id, quote }],
        };
      }
    }

    // 退一步：用最高分 chunk 的前几句
    const top = candidates[0];
    const quote = top.text.slice(0, 140).trim();
    if (quote.length >= 8) {
      return {
        ...n,
        evidence: [...(n.evidence ?? []), { chunkId: top.id, quote }],
      };
    }
    return n;
  });

  return { ...draft, graph: { ...draft.graph, nodes } };
}

/**
 * LLM 回源：对仍缺依据的 pending 节点，从候选原文中抽一句 quote。
 * 限制调用次数，避免审阅成本爆炸。
 */
export async function enrichEvidenceByLlm(input: {
  draft: KnowledgeGraphDraft;
  chunksById: Map<string, KnowledgeChunk>;
  openai: OpenAiClient;
  maxCalls?: number;
}): Promise<KnowledgeGraphDraft> {
  if (!input.openai.isConfigured()) return input.draft;
  const maxCalls = input.maxCalls ?? 12;
  let calls = 0;
  const nodes: KnowledgeGraphNode[] = [];

  for (const n of input.draft.graph.nodes) {
    if (calls >= maxCalls || !nodeNeedsEvidence(n, input.chunksById)) {
      nodes.push(n);
      continue;
    }
    const candidates = candidateChunksForNode(n, input.chunksById);
    if (candidates.length === 0) {
      nodes.push(n);
      continue;
    }

    const corpus = candidates
      .map((c, i) => `【片段${i + 1} id=${c.id}】\n${c.text.slice(0, 2500)}`)
      .join('\n\n');

    try {
      calls += 1;
      const result = await input.openai.chat(
        [
          {
            role: 'system',
            content:
              '你是知识库审阅助手。从给定原文片段中摘录一句能支撑该功能/页面/模块存在的短原文（20～120字），必须逐字来自原文，禁止改写。只输出 JSON：{"chunkId":"...","quote":"..."}；找不到则 {"chunkId":null,"quote":null}',
          },
          {
            role: 'user',
            content: `节点 kind=${n.kind} 标题=${n.title}\n摘要=${n.summary ?? '（无）'}\n\n原文：\n${corpus}`,
          },
        ],
        { temperature: 0, json: true },
      );
      const raw = JSON.parse(result.content) as {
        chunkId?: string | null;
        quote?: string | null;
      };
      const quote = (raw.quote ?? '').trim();
      const chunkId = (raw.chunkId ?? '').trim();
      const chunk = chunkId ? input.chunksById.get(chunkId) : undefined;
      if (quote.length >= 4 && chunk && quoteMatchesChunk(quote, chunk.text)) {
        nodes.push({
          ...n,
          evidence: [...(n.evidence ?? []), { chunkId: chunk.id, quote }],
        });
        continue;
      }
      // LLM 给的 chunkId 不对时，在候选里模糊找 quote
      if (quote.length >= 4) {
        let attached = false;
        for (const c of candidates) {
          if (quoteMatchesChunk(quote, c.text)) {
            nodes.push({
              ...n,
              evidence: [...(n.evidence ?? []), { chunkId: c.id, quote }],
            });
            attached = true;
            break;
          }
        }
        if (attached) continue;
      }
    } catch (err) {
      logger.warn(
        `节点 ${n.title} LLM 回源失败：${err instanceof Error ? err.message : err}`,
      );
    }
    nodes.push(n);
  }

  return { ...input.draft, graph: { ...input.draft.graph, nodes } };
}
