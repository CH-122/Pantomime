import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgeNodeKind,
  KnowledgePageMention,
  KnowledgePlanArg,
  KnowledgePlanIntent,
  KnowledgePlanResult,
  KnowledgePlanStep,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';
import { OpenAiClient } from '../llm/openai.client';
import { KnowledgeGraphDraftEntity } from './entities/knowledge-graph-draft.entity';

const ENTRY_MAX_DEPTH = 3;
const PREREQ_EXPAND_DEPTH = 2;

export interface KnowledgePlanOptions {
  /**
   * 允许在规则未命中时用 LLM 匹配。
   * Runtime 闭环内（turn>0）可关，降低延迟与费用。
   */
  allowLlmMatch?: boolean;
  /** 空消息时的提示（Console 试规划 vs Runtime） */
  emptyMessageHint?: string;
}

/**
 * 基于 Draft / 已发布包的规划：意图分流 → 匹配功能 → 抽参数 → 按关系排出步骤。
 * 匹配 / 意图：规则优先，不确定或失败且已配置 OPENAI_API_KEY 时用 LLM 兜底。
 * 不含宿主 Snapshot / act（Runtime 另注入投影后再结合 Snapshot 决策）。
 */
@Injectable()
export class KnowledgePlanService {
  private readonly logger = new Logger(KnowledgePlanService.name);

  constructor(
    @InjectRepository(KnowledgeGraphDraftEntity)
    private readonly drafts: Repository<KnowledgeGraphDraftEntity>,
    private readonly openai: OpenAiClient,
  ) {}

  async plan(platformId: string, message: string): Promise<KnowledgePlanResult> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) {
      throw new NotFoundException('尚无知识草稿，请先上传并抽取文档');
    }
    return this.planFromDraft(platformId, message, usableDraft(row));
  }

  /** Runtime：对已发布包做同款规划（无 Draft 依赖） */
  async planPublished(
    pkg: PlatformKnowledgePackage,
    message: string,
    options: KnowledgePlanOptions = {},
  ): Promise<KnowledgePlanResult> {
    const draft: KnowledgeGraphDraft = {
      platformId: pkg.platformId,
      updatedAt: pkg.publishedAt,
      sourceDocumentIds: pkg.sourceDocumentIds,
      graph: pkg.graph,
      pageMentions: pkg.pageMentions,
      chunkIds: pkg.chunks.map((c) => c.id),
    };
    return this.planFromDraft(pkg.platformId, message, draft, {
      allowLlmMatch: options.allowLlmMatch ?? true,
      emptyMessageHint: options.emptyMessageHint ?? '缺少用户目标，无法匹配知识节点',
    });
  }

  async planFromDraft(
    platformId: string,
    message: string,
    draft: KnowledgeGraphDraft,
    options: KnowledgePlanOptions = {},
  ): Promise<KnowledgePlanResult> {
    const allowLlmMatch = options.allowLlmMatch !== false;
    const raw = String(message || '').trim();
    if (!raw) {
      return emptyResult(platformId, '', 'operate', [
        options.emptyMessageHint ??
          '请输入要验证的意图，例如「加入 1111 课程」或「工作台有哪些模块」',
      ]);
    }

    const warnings: string[] = [];
    if (draft.graph.nodes.length === 0) {
      return emptyResult(platformId, raw, 'operate', [
        '知识图中没有可用功能（可能均已拒绝或尚未抽取）',
      ]);
    }

    const intent = await this.resolveIntent(raw, warnings);

    let matched = pickFeature(raw, draft.graph.nodes, draft.graph.edges, intent);
    let matchVia: 'rules' | 'llm' | null = matched ? 'rules' : null;

    if (!matched && allowLlmMatch && this.openai.isConfigured()) {
      try {
        matched = await this.pickFeatureByLlm(
          raw,
          draft.graph.nodes,
          intent,
        );
        if (matched) matchVia = 'llm';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`LLM 匹配失败：${msg}`);
        warnings.push(`大模型匹配失败，已回退规则结果：${msg}`);
      }
    } else if (!matched && !this.openai.isConfigured()) {
      warnings.push(
        '当前未配置 OPENAI_API_KEY，试规划仅用规则匹配；配置后可对自然语言意图做语义匹配',
      );
    } else if (!matched && !allowLlmMatch) {
      warnings.push('本轮跳过知识语义匹配（规则未命中）');
    }

    if (matched && intent === 'list') {
      const remapped = preferListRootWithChildren(
        matched,
        draft.graph.nodes,
        draft.graph.edges,
        raw,
      );
      if (remapped && remapped.id !== matched.id) {
        warnings.push(
          `清单根节点由「${matched.title}」调整为「${remapped.title}」（优先有 contains 出边的页面/模块）`,
        );
        matched = remapped;
        matchVia = matchVia ?? 'rules';
      }
    }

    if (!matched) {
      return {
        ...emptyResult(platformId, raw, intent, [
          ...warnings,
          '未能匹配到功能节点，请换更接近文档标题的说法，或先在审阅中确认功能名',
        ]),
      };
    }

    if (matchVia === 'llm') {
      warnings.push('功能匹配由大模型完成');
    }

    const args = intent === 'operate' ? extractArgs(raw, matched) : [];
    const relatedEdges = draft.graph.edges
      .filter((e) => e.from === matched!.id || e.to === matched!.id)
      .map((e) => ({
        fromTitle: titleOf(e.from, draft.graph.nodes),
        toTitle: titleOf(e.to, draft.graph.nodes),
        rel: e.rel,
        reviewStatus: e.reviewStatus,
      }));

    const pageMentions = collectPageMentions(
      matched,
      draft.pageMentions,
      relatedEdges,
      intent,
    );

    const steps =
      intent === 'list'
        ? isHomeHubListQuery(raw) || looksLikeHomeHubNode(matched, draft.graph.nodes)
          ? buildHomeHubListSteps(
              matched,
              draft.graph.nodes,
              draft.graph.edges,
              warnings,
            )
          : buildListSteps(
              matched,
              draft.graph.nodes,
              draft.graph.edges,
              warnings,
            )
        : buildOperateSteps(
            matched,
            draft.graph.nodes,
            draft.graph.edges,
            pageMentions,
            warnings,
          );

    if (matched.reviewStatus === 'pending') {
      warnings.push(`匹配功能「${matched.title}」仍为待审状态`);
    }
    if (steps.some((s) => s.reviewStatus === 'pending')) {
      warnings.push('规划路径中含待审节点，仅作验证参考');
    }

    return {
      platformId,
      message: raw,
      intent,
      matched: {
        featureId: matched.featureId,
        title: matched.title,
        summary: matched.summary,
        reviewStatus: matched.reviewStatus,
        confidence: matched.confidence,
      },
      args,
      steps,
      relatedEdges,
      pageMentions,
      warnings,
      dryRun: true,
    };
  }

  private async resolveIntent(
    message: string,
    warnings: string[],
  ): Promise<KnowledgePlanIntent> {
    const ruled = classifyIntentByRules(message);
    if (ruled !== 'uncertain') return ruled;

    if (!this.openai.isConfigured()) {
      warnings.push('意图规则不确定且未配置大模型，已按操作路径处理');
      return 'operate';
    }

    try {
      const intent = await this.classifyIntentByLlm(message);
      if (intent) {
        warnings.push(`意图由大模型判定为「${intent === 'list' ? '清单' : '操作'}」`);
        return intent;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`LLM 意图分类失败：${msg}`);
      warnings.push(`大模型意图分类失败，已按操作路径处理：${msg}`);
    }
    return 'operate';
  }

  private async classifyIntentByLlm(
    message: string,
  ): Promise<KnowledgePlanIntent | null> {
    const result = await this.openai.chat(
      [
        {
          role: 'system',
          content: `你是意图分类器。判断用户一句话是「清单/说明」还是「操作/执行」。
只输出 JSON：{"intent":"list"|"operate","reason":string}
- list：询问有哪些模块/功能/包含什么、列举子能力
- operate：要去做某事、打开/进入/加入/填写等操作路径`,
        },
        { role: 'user', content: message },
      ],
      { temperature: 0, json: true, purpose: 'knowledge_plan_intent' },
    );

    let parsed: { intent?: string } = {};
    try {
      parsed = JSON.parse(result.content) as { intent?: string };
    } catch {
      return null;
    }
    if (parsed.intent === 'list' || parsed.intent === 'operate') {
      return parsed.intent;
    }
    return null;
  }

  private async pickFeatureByLlm(
    message: string,
    nodes: KnowledgeGraphFeatureNode[],
    intent: KnowledgePlanIntent,
  ): Promise<KnowledgeGraphFeatureNode | null> {
    const catalog = nodes
      .slice(0, 80)
      .map(
        (n, i) =>
          `${i + 1}. featureId=${n.featureId} kind=${nodeKind(n)} title=${n.title}${n.summary ? ` summary=${n.summary.slice(0, 80)}` : ''}`,
      )
      .join('\n');

    const preference =
      intent === 'list'
        ? '- 用户在问「有哪些模块/功能」时，优先选 kind=module 的模块节点；不要只选 page 或 feature'
        : '- 优先选 kind=feature 的具体功能；宁可选子功能，不要只选 module 父级';

    const result = await this.openai.chat(
      [
        {
          role: 'system',
          content: `你是业务意图匹配器。根据用户一句话，从候选功能列表中选出最匹配的一个。
只输出 JSON：{"featureId": string|null, "reason": string}
规则：
- 用户话里夹杂参数（如课程号 1111）时，仍应匹配对应动作功能（如「加入课程」）
${preference}
- 实在无法匹配时 featureId 为 null`,
        },
        {
          role: 'user',
          content: `用户意图：${message}\n\n候选功能：\n${catalog}`,
        },
      ],
      { temperature: 0, json: true, purpose: 'knowledge_plan_match' },
    );

    let parsed: { featureId?: string | null } = {};
    try {
      parsed = JSON.parse(result.content) as { featureId?: string | null };
    } catch {
      return null;
    }
    const fid = String(parsed.featureId || '').trim();
    if (!fid) return null;
    return (
      nodes.find(
        (n) => n.featureId === fid || n.id === fid || n.id === `feat:${fid}`,
      ) ?? null
    );
  }
}

function usableDraft(row: KnowledgeGraphDraftEntity): KnowledgeGraphDraft {
  const nodes = row.graph.nodes.filter((n) => n.reviewStatus !== 'rejected');
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = row.graph.edges.filter(
    (e) =>
      e.reviewStatus !== 'rejected' &&
      nodeIds.has(e.from) &&
      nodeIds.has(e.to),
  );
  const pageMentions = row.pageMentions.filter(
    (m) => m.reviewStatus !== 'rejected',
  );
  return {
    platformId: row.platformId,
    updatedAt: row.updatedAt.toISOString(),
    sourceDocumentIds: row.sourceDocumentIds,
    graph: { nodes, edges },
    pageMentions,
    chunkIds: row.chunkIds,
  };
}

function emptyResult(
  platformId: string,
  message: string,
  intent: KnowledgePlanIntent,
  warnings: string[],
): KnowledgePlanResult {
  return {
    platformId,
    message,
    intent,
    matched: null,
    args: [],
    steps: [],
    relatedEdges: [],
    pageMentions: [],
    warnings,
    dryRun: true,
  };
}

/** 规则意图：明确 list / 明确 operate / 不确定交 LLM */
function classifyIntentByRules(
  message: string,
): KnowledgePlanIntent | 'uncertain' {
  const text = message.trim();
  const listStrong =
    /(有哪些|有什么|包括哪些|包含哪些|哪些模块|哪些功能|功能列表|模块列表|列出|列举)/.test(
      text,
    ) ||
    /(模块|功能|能力).{0,6}(有哪些|有什么|包括|包含)/.test(text) ||
    /(有哪些|有什么).{0,8}(模块|功能|能力|子模块)/.test(text);

  const operateStrong =
    /(加入|打开|进入|跳转|填写|提交|点击|执行|帮我|去|前往|注册|登录|退出|删除|创建|修改)/.test(
      text,
    );

  if (listStrong && !operateStrong) return 'list';
  if (operateStrong && !listStrong) return 'operate';
  if (listStrong && operateStrong) return 'uncertain';

  // 短问句含「模块/功能」且无动作词 → 偏 list，但仍不够强则 uncertain
  if (
    /(模块|功能|子模块)/.test(text) &&
    /(什么|哪些|多少|怎么看|介绍)/.test(text)
  ) {
    return 'list';
  }

  if (text.length <= 24 && /(模块|功能)/.test(text) && !operateStrong) {
    return 'uncertain';
  }

  return 'operate';
}

/** 去掉空白与数字，便于「加入 1111 课程」对齐「加入课程」 */
function compactKey(text: string): string {
  return text.toLowerCase().replace(/[\s0-9_\-./\\]+/g, '');
}

function nodeKind(node: KnowledgeGraphFeatureNode): KnowledgeNodeKind {
  return node.kind ?? 'feature';
}

function pickFeature(
  message: string,
  nodes: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
  intent: KnowledgePlanIntent,
): KnowledgeGraphFeatureNode | null {
  const lower = message.toLowerCase();
  const compactMsg = compactKey(message);
  const childCount = countOutboundContains(edges);
  let best: { node: KnowledgeGraphFeatureNode; score: number } | null = null;

  for (const node of nodes) {
    let score = 0;
    const title = node.title.toLowerCase();
    const compactTitle = compactKey(node.title);
    const fid = node.featureId.toLowerCase();

    if (title && lower.includes(title)) score += 12 + title.length;
    if (compactTitle.length >= 2 && compactMsg.includes(compactTitle)) {
      score += 14 + compactTitle.length;
    }
    if (compactTitle.length >= 2 && isSubsequence(compactTitle, compactMsg)) {
      score += 8 + compactTitle.length;
    }
    if (fid && (lower.includes(fid) || compactMsg.includes(compactKey(fid)))) {
      score += 6;
    }

    for (const token of tokenize(node.title)) {
      if (token.length >= 2 && lower.includes(token)) score += 2;
    }
    for (const bi of bigrams(compactTitle)) {
      if (compactMsg.includes(bi)) score += 1.5;
    }

    if (node.summary) {
      for (const token of tokenize(node.summary).slice(0, 8)) {
        if (token.length >= 2 && lower.includes(token)) score += 1;
      }
    }

    if (intent === 'list') {
      // 偏好 module/page，且强烈偏好有 contains 出边的清单根
      if (nodeKind(node) === 'module') score += 10;
      else if (nodeKind(node) === 'page') score += 6;
      else score -= 4;
      const kids = childCount.get(node.id) ?? 0;
      score += Math.min(kids, 12) * 4;
      if (kids === 0) score -= 8;
    } else {
      // 偏好 feature 与更具体（更长标题）的命中
      if (nodeKind(node) === 'feature') score += 6;
      else if (nodeKind(node) === 'module') score -= 3;
      score += Math.min(compactTitle.length, 16) * 0.08;
    }

    if (!best || score > best.score) best = { node, score };
  }

  if (!best || best.score < 4) return null;
  return best.node;
}

function countOutboundContains(
  edges: KnowledgeGraphEdge[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const e of edges) {
    if (e.rel !== 'contains') continue;
    map.set(e.from, (map.get(e.from) ?? 0) + 1);
  }
  return map;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i >= needle.length) return true;
  }
  return needle.length === 0;
}

function bigrams(text: string): string[] {
  if (text.length < 2) return [];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i += 1) {
    out.push(text.slice(i, i + 2));
  }
  return out;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s/|｜、，,。；;:：\-—_]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function extractArgs(
  message: string,
  feature: KnowledgeGraphFeatureNode,
): KnowledgePlanArg[] {
  const args: KnowledgePlanArg[] = [];
  const quoted = message.match(/[「『"']([^」』"']+)[」』"']/);
  if (quoted?.[1]) {
    args.push({ key: 'target', label: '目标', value: quoted[1].trim() });
  }

  const titleTokens = tokenize(feature.title);
  const stripped = titleTokens.reduce(
    (s, t) => s.replace(new RegExp(escapeRegExp(t), 'ig'), ' '),
    message,
  );
  const stripped2 = compactKey(feature.title)
    ? message.replace(
        new RegExp(
          compactKey(feature.title)
            .split('')
            .map(escapeRegExp)
            .join('[\\s0-9_\\-]*'),
          'i',
        ),
        ' ',
      )
    : stripped;

  const code = `${stripped} ${stripped2}`.match(
    /(?:课程|班|编号|id|ID)?\s*([A-Za-z]?\d{2,}[A-Za-z0-9_-]*)/,
  );
  if (code?.[1] && !args.some((a) => a.value === code[1])) {
    args.push({
      key: 'courseCode',
      label: guessArgLabel(feature.title),
      value: code[1],
    });
  }

  return args;
}

function guessArgLabel(featureTitle: string): string {
  if (/课程/.test(featureTitle)) return '课程标识';
  if (/考试/.test(featureTitle)) return '考试标识';
  return '参数';
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectPageMentions(
  matched: KnowledgeGraphFeatureNode,
  mentions: KnowledgePageMention[],
  relatedEdges: Array<{ fromTitle: string; toTitle: string }>,
  intent: KnowledgePlanIntent = 'operate',
): KnowledgePlanResult['pageMentions'] {
  const matchedTitle = matched.title.toLowerCase();
  const filtered = mentions.filter((m) => {
    // 清单意图：页面提及不是模块清单，只保留已接受且带路径的少量提示
    if (intent === 'list') {
      if (m.reviewStatus !== 'accepted') return false;
      if (!m.hintedPath?.trim()) return false;
    }
    const blob = `${m.label} ${m.hintedPath ?? ''}`.toLowerCase();
    return (
      blob.includes(matchedTitle) ||
      matchedTitle.includes(m.label.toLowerCase()) ||
      relatedEdges.some(
        (e) =>
          blob.includes(e.fromTitle.toLowerCase()) ||
          blob.includes(e.toTitle.toLowerCase()),
      )
    );
  });
  const capped = intent === 'list' ? filtered.slice(0, 5) : filtered;
  return capped.map((m) => ({
    label: m.label,
    hintedPath: m.hintedPath,
    reviewStatus: m.reviewStatus,
  }));
}

/** list 意图：若当前匹配无 contains 出边，改挂到标题相近且有子项的 page/module */
function preferListRootWithChildren(
  matched: KnowledgeGraphFeatureNode,
  nodes: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
  message: string,
): KnowledgeGraphFeatureNode {
  const childCount = countOutboundContains(edges);
  if ((childCount.get(matched.id) ?? 0) > 0) return matched;

  const msg = compactKey(message);
  const matchedKey = compactKey(matched.title);
  let best: { node: KnowledgeGraphFeatureNode; score: number } | null = null;

  for (const node of nodes) {
    if (node.id === matched.id) continue;
    if (node.reviewStatus === 'rejected') continue;
    const kids = childCount.get(node.id) ?? 0;
    if (kids === 0) continue;
    const kind = nodeKind(node);
    if (kind !== 'module' && kind !== 'page') continue;

    const titleKey = compactKey(node.title);
    let score = kids * 3;
    if (kind === 'page') score += 4;
    if (kind === 'module') score += 2;
    if (
      titleKey.includes(matchedKey) ||
      matchedKey.includes(titleKey) ||
      (matchedKey.length >= 2 && titleKey.includes(matchedKey.slice(0, 2)))
    ) {
      score += 20;
    }
    if (msg && titleKey && msg.includes(titleKey)) score += 8;
    if (msg.includes('首页') && titleKey.includes('首页')) score += 12;
    // 若 matched 是该节点的 contains 子节点，优先用父级作清单根
    const isParent = edges.some(
      (e) =>
        e.rel === 'contains' && e.from === node.id && e.to === matched.id,
    );
    if (isParent) score += 15;

    if (!best || score > best.score) best = { node, score };
  }

  return best && best.score >= 20 ? best.node : matched;
}

function isHomeHubListQuery(message: string): boolean {
  const m = message.trim();
  if (!/(首页|主页|门户|主站)/.test(m)) return false;
  return /(有哪些|哪些|包括|包含|什么模块|什么功能|入口|模块|功能列表)/.test(m);
}

function looksLikeHomeHubNode(
  node: KnowledgeGraphFeatureNode,
  nodes: KnowledgeGraphFeatureNode[],
): boolean {
  const title = node.title || '';
  if (/(首页|门户|主页)/.test(title)) return true;
  const paths = (node.routes ?? [])
    .map((r) => r.hintedPath)
    .filter(Boolean) as string[];
  if (paths.length === 0) return false;
  const pathSet = new Set(paths);
  let siblings = 0;
  for (const n of nodes) {
    if (n.id === node.id || nodeKind(n) !== 'page') continue;
    for (const r of n.routes ?? []) {
      if (r.hintedPath && pathSet.has(r.hintedPath)) {
        siblings += 1;
        break;
      }
    }
  }
  return siblings >= 1;
}

/** 同 path 或标题形态拆分的首页 Page 集合 */
function collectHomeVariantPages(
  seed: KnowledgeGraphFeatureNode,
  nodes: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
): KnowledgeGraphFeatureNode[] {
  const pages = nodes.filter(
    (n) => n.reviewStatus !== 'rejected' && nodeKind(n) === 'page',
  );
  const seedPaths = new Set(
    (seed.routes ?? [])
      .map((r) => r.hintedPath?.trim())
      .filter((p): p is string => Boolean(p)),
  );
  // 若 seed 是 module，收其 contains 的 page
  const childPageIds = new Set<string>();
  if (nodeKind(seed) === 'module') {
    for (const e of edges) {
      if (e.rel === 'contains' && e.from === seed.id) childPageIds.add(e.to);
    }
  }

  const scored: Array<{ node: KnowledgeGraphFeatureNode; score: number }> = [];
  for (const p of pages) {
    let score = 0;
    const title = p.title || '';
    if (/(首页|门户|主页)/.test(title)) score += 4;
    if (/[·・]/.test(title) && /(首页|门户)/.test(title)) score += 6;
    if (
      /(product|custom|area|jxjy|qstlss|形态|专属|产品站|高校|继续教育)/i.test(
        `${title} ${p.summary ?? ''}`,
      )
    ) {
      score += 3;
    }
    for (const r of p.routes ?? []) {
      const path = r.hintedPath?.trim();
      if (!path) continue;
      if (seedPaths.has(path)) score += 8;
      if (/\/home(\/|$)|index/i.test(path)) score += 2;
    }
    if (childPageIds.has(p.id)) score += 5;
    if (p.id === seed.id && nodeKind(seed) === 'page') score += 5;
    if (score >= 4) scored.push({ node: p, score });
  }

  scored.sort((a, b) => b.score - a.score);
  const out: KnowledgeGraphFeatureNode[] = [];
  const seen = new Set<string>();
  for (const row of scored) {
    if (seen.has(row.node.id)) continue;
    seen.add(row.node.id);
    out.push(row.node);
    if (out.length >= 12) break;
  }
  if (out.length === 0 && nodeKind(seed) === 'page') out.push(seed);
  return out;
}

/**
 * 首页/门户清单：不追问内部类型；列出知识库可能形态摘要，并声明以当页为准。
 */
function buildHomeHubListSteps(
  target: KnowledgeGraphFeatureNode,
  nodes: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
  warnings: string[],
): KnowledgePlanStep[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ordered: KnowledgePlanStep[] = [];
  let order = 1;
  const listedIds = new Set<string>();

  ordered.push(
    toStep(
      order++,
      'action',
      target,
      '门户首页清单（干跑）：下列为知识库中的可能形态/入口摘要，不是追问你当前租户类型',
    ),
  );
  listedIds.add(target.featureId);

  const variants = collectHomeVariantPages(target, nodes, edges);
  const multi = variants.length > 1;

  warnings.push(
    multi
      ? `首页入口随门户/租户配置变化；干跑无法得知你屏幕上的形态，也不会追问 product/custom 等内部类型。下列 ${variants.length} 种为知识库可能形态；真用时以打开首页后的页面扫描为准`
      : '首页入口可能随门户配置变化；干跑仅按知识库展开。真用时以打开首页后屏幕上的入口为准，不会追问内部类型名',
  );

  for (const page of variants) {
    if (listedIds.has(page.featureId)) {
      // 仍展开其子功能
    } else {
      listedIds.add(page.featureId);
      const path =
        page.routes?.map((r) => r.hintedPath).filter(Boolean).join('、') ||
        '路由见知识库';
      ordered.push(
        toStep(
          order++,
          'module',
          page,
          multi
            ? `可能形态页面（${path}）；仅当实际门户为此形态时可见其下入口`
            : `首页页面（${path}）`,
        ),
      );
    }

    const feats = edges.filter(
      (e) => e.rel === 'contains' && e.from === page.id,
    );
    let featListed = 0;
    for (const fe of feats) {
      const f = byId.get(fe.to);
      if (!f || nodeKind(f) !== 'feature') continue;
      if (listedIds.has(f.featureId)) continue;
      listedIds.add(f.featureId);
      ordered.push(
        toStep(
          order++,
          'module',
          f,
          `「${page.title}」下入口/功能（知识库）`,
        ),
      );
      featListed += 1;
      if (featListed >= 10) {
        warnings.push(
          `形态「${page.title}」下入口较多，清单已截断为前 ${featListed} 项`,
        );
        break;
      }
    }
  }

  if (variants.length === 0) {
    warnings.push(
      '知识库中未识别到首页形态页面；请按「门户首页·形态名」拆分文档后重抽，或到图谱检查 contains',
    );
  } else if (
    variants.every(
      (p) =>
        !edges.some((e) => e.rel === 'contains' && e.from === p.id),
    )
  ) {
    warnings.push(
      '已找到首页相关页面，但缺少 page→feature 包含边；请补抽各形态下的入口功能',
    );
  }

  return ordered;
}

function buildListSteps(
  target: KnowledgeGraphFeatureNode,
  nodes: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
  warnings: string[],
): KnowledgePlanStep[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ordered: KnowledgePlanStep[] = [];
  let order = 1;
  const listedIds = new Set<string>();

  const ctxNote =
    nodeKind(target) === 'module'
      ? '清单上下文（模块，按 contains 展开下属页面/子模块）'
      : '清单上下文（按 contains 展开子项）';
  ordered.push(toStep(order++, 'action', target, ctxNote));
  listedIds.add(target.featureId);

  const children = edges.filter(
    (e) => e.rel === 'contains' && e.from === target.id,
  );

  function listChild(
    n: KnowledgeGraphFeatureNode,
    note: string,
  ): void {
    if (listedIds.has(n.featureId)) return;
    listedIds.add(n.featureId);
    ordered.push(toStep(order++, 'module', n, note));
  }

  let pageCount = 0;
  let otherCount = 0;
  for (const e of children) {
    const n = byId.get(e.to);
    if (!n) continue;
    const kind = nodeKind(n);
    if (kind === 'page') {
      pageCount += 1;
      listChild(n, '下属页面（contains）');
      const features = edges.filter(
        (ce) => ce.rel === 'contains' && ce.from === n.id,
      );
      for (const fe of features) {
        const f = byId.get(fe.to);
        if (!f || nodeKind(f) !== 'feature') continue;
        listChild(f, `页面「${n.title}」下功能（contains）`);
      }
    } else if (kind === 'module') {
      otherCount += 1;
      listChild(n, '子模块（contains）');
    } else {
      otherCount += 1;
      listChild(n, '子功能（contains）');
    }
  }

  if (children.length === 0) {
    warnings.push(
      `「${target.title}」暂无出边包含关系，无法展开清单；请到图谱查看该页/模块是否缺少 page→feature（或 module→page）的包含边，或重抽文档补全子项。下方路由提示不能代替模块清单`,
    );
  } else {
    const parts: string[] = [];
    if (pageCount > 0) parts.push(`${pageCount} 个页面`);
    if (otherCount > 0) parts.push(`${otherCount} 个其他子项`);
    warnings.push(
      `已按 IA 包含关系列出${parts.length ? `：${parts.join('、')}` : ` ${children.length} 项`}（干跑，非操作路径）`,
    );
  }

  return ordered;
}

function buildOperateSteps(
  target: KnowledgeGraphFeatureNode,
  nodes: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
  pageMentions: KnowledgePlanResult['pageMentions'],
  warnings: string[],
): KnowledgePlanStep[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ordered: KnowledgePlanStep[] = [];
  let order = 1;
  const usedFeatureIds = new Set<string>();

  function pushStep(
    kind: KnowledgePlanStep['kind'],
    node: KnowledgeGraphFeatureNode,
    note?: string,
  ): void {
    if (node.id === target.id && kind !== 'action') return;
    if (usedFeatureIds.has(node.featureId)) return;
    usedFeatureIds.add(node.featureId);
    ordered.push(toStep(order++, kind, node, note));
  }

  const entryChain = collectEntryChain(target.id, edges, ENTRY_MAX_DEPTH);
  for (const id of entryChain) {
    const n = byId.get(id);
    if (!n) continue;
    const kind = nodeKind(n);
    if (kind !== 'page' && kind !== 'module') continue;
    const note =
      kind === 'page'
        ? '建议先进入该页面'
        : '建议先进入该模块';
    pushStep('entry', n, note);
  }

  const routeHint = hintedPathFromPageAncestors(target, entryChain, byId);
  const mentionHint = pageMentions.find((m) =>
    Boolean(m.hintedPath?.trim()),
  )?.hintedPath?.trim();
  const hintedPath = routeHint ?? mentionHint;

  if (hintedPath && entryChain.length === 0) {
    warnings.push(
      routeHint
        ? `图谱无 contains 入口链，使用页面 routes：${hintedPath}`
        : `未找到图谱入口边，可用页面提及作参考：${pageMentions.find((m) => m.hintedPath)?.label ?? '页面'} → ${hintedPath}`,
    );
  } else if (hintedPath) {
    const lastEntry = ordered.filter((s) => s.kind === 'entry').at(-1);
    if (lastEntry) {
      const src = routeHint ? '页面 routes' : '页面提及';
      lastEntry.note = `${lastEntry.note ?? '建议先进入'}；${src} ${hintedPath}`;
    }
  }

  const prereqIds = collectPrerequisites(
    target.id,
    edges,
    PREREQ_EXPAND_DEPTH,
  );
  for (const id of prereqIds) {
    const n = byId.get(id);
    if (!n) continue;
    pushStep('prerequisite', n, '依赖/前置：规划上应先满足');
  }

  pushStep('action', target, '目标动作（干跑，不执行页面操作）');

  const related = edges.filter(
    (e) => e.rel === 'related' && (e.from === target.id || e.to === target.id),
  );
  for (const e of related.slice(0, 3)) {
    const otherId = e.from === target.id ? e.to : e.from;
    const n = byId.get(otherId);
    if (!n) continue;
    pushStep('related', n, '相关功能（非强制）');
  }

  const hasEntryOrPrereq = ordered.some(
    (s) => s.kind === 'entry' || s.kind === 'prerequisite',
  );
  const hasPageHint = Boolean(hintedPath);
  if (!hasEntryOrPrereq && !hasPageHint) {
    warnings.push('未找到入口或前置关系，仅给出目标功能一步');
  }

  return ordered;
}

/** 从近到远祖先中取首个 page.routes.hintedPath */
function hintedPathFromPageAncestors(
  target: KnowledgeGraphFeatureNode,
  entryChain: string[],
  byId: Map<string, KnowledgeGraphFeatureNode>,
): string | undefined {
  const orderedIds: string[] = [...entryChain].reverse();
  if (nodeKind(target) === 'page') {
    orderedIds.unshift(target.id);
  }
  for (const id of orderedIds) {
    const n = byId.get(id);
    if (!n || nodeKind(n) !== 'page') continue;
    const path = n.routes
      ?.map((r) => r.hintedPath?.trim())
      .find((p) => Boolean(p));
    if (path) return path;
  }
  return undefined;
}

/** 沿 contains 向上收集祖先，返回根→…→直接父（不含 target） */
function collectEntryChain(
  targetId: string,
  edges: KnowledgeGraphEdge[],
  maxDepth: number,
): string[] {
  const parentsOf = new Map<string, string[]>();
  for (const e of edges) {
    if (e.rel !== 'contains') continue;
    const list = parentsOf.get(e.to) ?? [];
    list.push(e.from);
    parentsOf.set(e.to, list);
  }

  const chain: string[] = [];
  const seen = new Set<string>([targetId]);
  let current = targetId;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    const parents = parentsOf.get(current) ?? [];
    const next = parents.find((p) => !seen.has(p));
    if (!next) break;
    seen.add(next);
    chain.push(next);
    current = next;
  }

  return chain.reverse();
}

/** 收集前置：深度优先按层展开 depends_on / prerequisite（边 to → 依赖 from） */
function collectPrerequisites(
  targetId: string,
  edges: KnowledgeGraphEdge[],
  maxDepth: number,
): string[] {
  const depsOf = new Map<string, string[]>();
  for (const e of edges) {
    if (e.rel !== 'depends_on' && e.rel !== 'prerequisite') continue;
    const list = depsOf.get(e.to) ?? [];
    list.push(e.from);
    depsOf.set(e.to, list);
  }

  const ordered: string[] = [];
  const seen = new Set<string>([targetId]);

  function walk(id: string, depth: number): void {
    if (depth > maxDepth) return;
    const deps = depsOf.get(id) ?? [];
    for (const dep of deps) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      walk(dep, depth + 1);
      ordered.push(dep);
    }
  }

  walk(targetId, 1);
  return ordered;
}

function toStep(
  order: number,
  kind: KnowledgePlanStep['kind'],
  node: KnowledgeGraphFeatureNode,
  note?: string,
): KnowledgePlanStep {
  return {
    order,
    kind,
    featureId: node.featureId,
    title: node.title,
    summary: node.summary,
    reviewStatus: node.reviewStatus,
    note,
  };
}

function titleOf(id: string, nodes: KnowledgeGraphFeatureNode[]): string {
  return nodes.find((n) => n.id === id)?.title ?? id.replace(/^feat:/, '');
}
