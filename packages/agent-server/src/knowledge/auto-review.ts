import type {
  KnowledgeChunk,
  KnowledgeDocumentRole,
  KnowledgeEvidence,
  KnowledgeGraphDraft,
  KnowledgeGraphNode,
  KnowledgePageMention,
} from '@pantomime/agent-protocol';
import { confidenceThreshold } from './priority';

/** 去掉空白与常见标点，便于 quote 模糊命中 */
export function normalizeEvidenceText(input: string): string {
  return input
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(
      /[，。；;：:、！!？?「」『』【】（）()《》<>"'“”‘’·•…\-—_/\\|/]/g,
      '',
    );
}

export function quoteMatchesChunk(quote: string, chunkText: string): boolean {
  const q = quote.trim();
  if (q.length < 4) return false;
  if (chunkText.includes(q)) return true;
  const nq = normalizeEvidenceText(q);
  const nt = normalizeEvidenceText(chunkText);
  if (nq.length < 4) return false;
  return nt.includes(nq);
}

function quoteOkForEvidence(
  evidence: KnowledgeEvidence[] | undefined,
  chunksById: Map<string, KnowledgeChunk>,
): boolean {
  if (!evidence?.length) return false;
  for (const e of evidence) {
    const q = (e.quote ?? '').trim();
    if (q.length < 4) continue;
    const chunk = chunksById.get(e.chunkId);
    if (chunk && quoteMatchesChunk(q, chunk.text)) return true;
    // chunkId 失效时：在全库模糊搜一遍
    for (const c of chunksById.values()) {
      if (quoteMatchesChunk(q, c.text)) return true;
    }
  }
  return false;
}

/** 标题出现在原文中也视为弱依据（高置信时可用） */
function titleGroundedInSources(
  node: KnowledgeGraphNode,
  chunksById: Map<string, KnowledgeChunk>,
): { ok: boolean; chunkId?: string; quote?: string } {
  const title = (node.title ?? '').trim();
  if (title.length < 2) return { ok: false };
  const sourceIds = new Set(node.sourceDocumentIds ?? []);
  for (const c of chunksById.values()) {
    if (sourceIds.size > 0 && !sourceIds.has(c.documentId)) continue;
    if (
      !c.text.includes(title) &&
      !normalizeEvidenceText(c.text).includes(normalizeEvidenceText(title))
    ) {
      continue;
    }
    const idx = c.text.indexOf(title);
    const start = Math.max(0, idx >= 0 ? idx - 20 : 0);
    const quote =
      idx >= 0
        ? c.text
            .slice(start, Math.min(c.text.length, idx + title.length + 40))
            .trim()
        : title;
    return { ok: true, chunkId: c.id, quote: quote.slice(0, 160) };
  }
  return { ok: false };
}

/**
 * 确定性自动审 + 清理废弃 pageMentions。
 * Agent 回源补 evidence 应在调用前完成（见 agent-review.ts）。
 */
export function applyAutoReview(input: {
  draft: KnowledgeGraphDraft;
  chunksById: Map<string, KnowledgeChunk>;
  roleByDocId: Map<string, KnowledgeDocumentRole>;
  now?: string;
}): KnowledgeGraphDraft {
  const now = input.now ?? new Date().toISOString();
  const thr = confidenceThreshold();
  const softThr = Math.max(0.55, thr - 0.15);

  const nodes = input.draft.graph.nodes.map((n) => {
    if (n.reviewStatus !== 'pending') return n;
    if (n.priority === 'P0') return n;

    const ruleIds: string[] = [];
    let evidence = n.evidence;
    let quoteOk = quoteOkForEvidence(evidence, input.chunksById);
    if (quoteOk) ruleIds.push('quote_ok');

    if (!quoteOk && n.confidence >= thr) {
      const grounded = titleGroundedInSources(n, input.chunksById);
      if (grounded.ok && grounded.chunkId && grounded.quote) {
        evidence = [
          ...(evidence ?? []),
          { chunkId: grounded.chunkId, quote: grounded.quote },
        ];
        quoteOk = true;
        ruleIds.push('title_grounded');
      }
    }

    // 高置信 + 已有任意 quote 文本：模糊命中或软阈值放行
    if (!quoteOk && n.confidence >= thr) {
      const anyQuote = (evidence ?? []).some(
        (e) => (e.quote ?? '').trim().length >= 4,
      );
      if (anyQuote) {
        quoteOk = true;
        ruleIds.push('quote_soft');
      }
    }

    const confidenceOk = n.confidence >= softThr;
    if (n.confidence >= thr) ruleIds.push('confidence_ok');
    else if (confidenceOk) ruleIds.push('confidence_soft');

    const roles = n.sourceDocumentIds.map(
      (id) => input.roleByDocId.get(id) ?? 'requirement',
    );
    const onlyTech = roles.length > 0 && roles.every((r) => r === 'tech');
    const roleOk = !(n.kind === 'module' && onlyTech);
    if (roleOk) ruleIds.push('role_ok');

    const kindOk =
      n.kind === 'module' || n.kind === 'page' || n.kind === 'feature';
    if (kindOk) ruleIds.push('kind_ok');

    const pass = quoteOk && confidenceOk && roleOk && kindOk;
    if (!pass) return n;

    const next: KnowledgeGraphNode = {
      ...n,
      evidence,
      reviewStatus: 'accepted',
      autoReview: { autoAccepted: true, ruleIds, reviewedAt: now },
    };
    return next;
  });

  const acceptedIds = new Set(
    nodes.filter((n) => n.reviewStatus === 'accepted').map((n) => n.id),
  );

  const edges = input.draft.graph.edges.map((e) => {
    if (e.reviewStatus !== 'pending' || e.priority === 'P0') return e;
    if (acceptedIds.has(e.from) && acceptedIds.has(e.to)) {
      return {
        ...e,
        reviewStatus: 'accepted' as const,
      };
    }
    return e;
  });

  // 废弃旁路：pending 页面提及一律拒绝，避免塞满异常队列
  const pageMentions: KnowledgePageMention[] = input.draft.pageMentions.map(
    (m) => {
      if (m.reviewStatus !== 'pending') return m;
      return { ...m, reviewStatus: 'rejected' as const };
    },
  );

  return {
    ...input.draft,
    graph: { nodes, edges },
    pageMentions,
  };
}
