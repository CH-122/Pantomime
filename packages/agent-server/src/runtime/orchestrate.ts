import type {
  A11yNode,
  AgentAct,
  ChatRequest,
  ChatResponse,
  ManifestFeature,
  PageSnapshot,
  PublishedManifest,
  RuntimeDecision,
} from '@pantomime/agent-protocol';
import {
  budgetExceededResponse,
  exploreStreakExceededResponse,
} from './act-budget';
import { routeIntentByRules } from './intent-router';
import { describePageFromSnapshot } from './page-describe';

/**
 * 规则编排（无 LLM 或 LLM 失败时的兜底）：
 * - 先意图路由（描述页 / 操作 / …）
 * - 有 snapshot → v2 精简 a11y 单步决策
 * - 无 snapshot → v1 Manifest 整段 execute
 */
export function orchestrate(
  request: ChatRequest,
  published: PublishedManifest | null,
): ChatResponse {
  if (request.context?.snapshot) {
    return orchestrateA11y(request, published);
  }
  return orchestrateManifest(request, published);
}

/** v2：基于当前页 a11y tree 产出下一步 act / done / ask */
function orchestrateA11y(
  request: ChatRequest,
  published: PublishedManifest | null,
): ChatResponse {
  const snapshot = request.context!.snapshot as PageSnapshot;
  const turn = request.context?.loop?.turn ?? 0;
  const history = request.context?.loop?.history ?? [];
  const lastOk = request.context?.loop?.lastOk;

  // 操作闭环中（turn>0）不再改道到「描述页」
  if (turn === 0 && history.length === 0) {
    const routed = routeIntentByRules(request.message);
    if (routed.intent === 'describe_page') {
      return describePageFromSnapshot(snapshot);
    }
    if (routed.intent === 'chat') {
      return {
        decision: {
          type: 'answer',
          markdown: '我主要帮你理解当前页并代为操作。可以问「当前页有什么」，或说「帮我加入课程」。',
        },
        reply:
          '我主要帮你理解当前页并代为操作。可以问「当前页有什么」，或直接说想做的事。',
      };
    }
  }

  const overBudget = budgetExceededResponse(turn);
  if (overBudget) return overBudget;
  const overExplore = exploreStreakExceededResponse(request.context?.loop);
  if (overExplore) return overExplore;

  const enabled = published?.features.filter((f) => f.enabled) ?? [];
  const intent = detectIntent(request.message, enabled);

  if (!intent) {
    // 未匹配操作意图时，直接概括当前页，避免空洞的「没识别到」
    const page = describePageFromSnapshot(snapshot);
    const names = enabled.map((f) => `「${f.title}」`).join('、');
    const tip = names
      ? `\n\n已知能力：${names}。也可以直接说要我帮你做什么。`
      : '\n\n也可以直接说要我帮你做什么，例如「帮我加入课程」。';
    return {
      decision: {
        type: 'answer',
        markdown: `${page.decision.type === 'answer' ? page.decision.markdown : page.reply}${tip}`,
        relatedFeatureIds: enabled.map((f) => f.featureId),
      },
      reply: `${page.reply}${tip}`,
    };
  }

  const extracted = extractArgs(request.message, intent.feature);
  const args: Record<string, unknown> = {
    ...(request.context?.args ?? {}),
    ...extracted,
  };

  const missing = missingRequiredParams(intent.feature, args);
  if (missing.length > 0) {
    return {
      decision: {
        type: 'ask',
        question: `请补充参数：${missing.join('、')}`,
        missingParams: missing,
      },
      reply: `好的，准备「${intent.feature.title}」。请告诉我${missing
        .map((p) => paramLabel(p))
        .join('、')}。`,
    };
  }

  // 上一轮提交类点击成功 → 收尾
  if (
    lastOk &&
    history.length > 0 &&
    isSubmitLike(history[history.length - 1]?.act)
  ) {
    return {
      decision: {
        type: 'done',
        summary: `已完成「${intent.feature.title}」`,
        args,
      },
      reply: `「${intent.feature.title}」相关操作已执行完毕。`,
    };
  }

  const next = planNextAct(intent.kind, snapshot, args, history);
  if (!next) {
    return {
      decision: {
        type: 'done',
        summary: '当前页未找到可继续的控件',
        args,
      },
      reply: `我在当前页没有找到「${intent.feature.title}」下一步可点的控件。可先打开对应页面再试。`,
    };
  }

  if (next.act.sensitivity === 'forbid') {
    return {
      decision: { type: 'refuse', reason: '该步骤禁止自动执行' },
      reply: '这一步不允许自动执行。',
    };
  }

  const confirmRequired = next.act.sensitivity === 'confirm';
  const decision: RuntimeDecision = {
    type: 'act',
    act: next.act,
    args,
    confirmRequired,
    confirmMessage: confirmRequired
      ? `即将${next.act.description ?? next.act.action}，是否继续？`
      : undefined,
  };

  return {
    decision,
    reply: next.reply,
  };
}

function planNextAct(
  kind: IntentKind,
  snapshot: PageSnapshot,
  args: Record<string, unknown>,
  history: Array<{ act: AgentAct; ok: boolean }>,
): { act: AgentAct; reply: string } | null {
  if (kind === 'join_course') {
    return planJoinCourse(snapshot, args, history);
  }
  if (kind === 'navigate') {
    const route = String(args.route ?? args.path ?? '');
    if (!route) return null;
    if (history.some((h) => h.act.action === 'navigate' && h.ok)) {
      return null;
    }
    return {
      act: {
        action: 'navigate',
        route,
        description: `打开 ${route}`,
        sensitivity: 'none',
      },
      reply: `正在打开 ${route}`,
    };
  }
  if (kind === 'search') {
    const query = String(args.query ?? '');
    const box = findNode(snapshot.tree, (n) => {
      if (n.role !== 'textbox') return false;
      return /搜索|查找|search|关键词/i.test(n.name);
    });
    if (box && normalize(box.value) !== normalize(query)) {
      if (alreadyDid(history, 'fill', box.uid)) return null;
      return {
        act: {
          action: 'fill',
          uid: box.uid,
          text: query,
          description: `填写搜索：${query}`,
          sensitivity: 'none',
        },
        reply: `在「${box.name}」填入搜索词`,
      };
    }
    const btn = findNode(snapshot.tree, (n) => {
      if (n.states?.includes('disabled')) return false;
      return (
        (n.role === 'button' || n.role === 'link') &&
        /搜索|查找|search/i.test(n.name)
      );
    });
    if (btn && !alreadyDid(history, 'click', btn.uid)) {
      return {
        act: {
          action: 'click',
          uid: btn.uid,
          description: `点击「${btn.name}」`,
          sensitivity: 'none',
        },
        reply: `点击「${btn.name}」`,
      };
    }
    return null;
  }
  return null;
}

function planJoinCourse(
  snapshot: PageSnapshot,
  args: Record<string, unknown>,
  history: Array<{ act: AgentAct; ok: boolean }>,
): { act: AgentAct; reply: string } | null {
  const classCode = String(args.classCode ?? '');

  const codeBox = findNode(snapshot.tree, (n) => {
    if (n.role !== 'textbox') return false;
    return /班级码|课程码|请输入|class\s*code|加课/i.test(n.name);
  });

  if (codeBox && normalize(codeBox.value) !== normalize(classCode)) {
    if (alreadyDid(history, 'fill', codeBox.uid) && normalize(codeBox.value) === normalize(classCode)) {
      // 已填对
    } else {
      return {
        act: {
          action: 'fill',
          uid: codeBox.uid,
          text: classCode,
          description: `填写班级码 ${classCode}`,
          sensitivity: 'none',
        },
        reply: `找到输入框「${codeBox.name}」，填入班级码`,
      };
    }
  }

  if (codeBox && normalize(codeBox.value) === normalize(classCode)) {
    const submit = findNode(snapshot.tree, (n) => {
      if (n.states?.includes('disabled')) return false;
      if (n.role !== 'button' && n.role !== 'link') return false;
      return /提交|确定|确认|加入|加课|完成/i.test(n.name);
    });
    if (submit && !alreadyDid(history, 'click', submit.uid)) {
      return {
        act: {
          action: 'click',
          uid: submit.uid,
          description: `点击「${submit.name}」`,
          sensitivity: 'confirm',
        },
        reply: `班级码已填好，下一步点击「${submit.name}」`,
      };
    }
  }

  // 输入框尚未出现：先点「加入课程」类入口
  const openBtn = findNode(snapshot.tree, (n) => {
    if (n.states?.includes('disabled')) return false;
    if (n.role !== 'button' && n.role !== 'link') return false;
    return /加入课程|加课|加入班级/i.test(n.name);
  });
  if (openBtn && !alreadyDid(history, 'click', openBtn.uid)) {
    // 若页面上已有班级码输入框，不必再点入口
    if (!codeBox) {
      return {
        act: {
          action: 'click',
          uid: openBtn.uid,
          description: `点击「${openBtn.name}」`,
          sensitivity: 'none',
        },
        reply: `先点击「${openBtn.name}」打开入口`,
      };
    }
  }

  // 有输入框但没找到提交按钮，且入口按钮存在且未点过 — 可能同页
  if (codeBox && openBtn && !alreadyDid(history, 'click', openBtn.uid)) {
    // 同页已有输入，跳过
  }

  if (
    codeBox &&
    normalize(codeBox.value) === normalize(classCode) &&
    history.some((h) => h.ok && isSubmitLike(h.act))
  ) {
    return null;
  }

  return null;
}

type IntentKind = 'join_course' | 'navigate' | 'search' | 'generic';

interface DetectedIntent {
  kind: IntentKind;
  feature: ManifestFeature;
}

function detectIntent(
  message: string,
  features: ManifestFeature[],
): DetectedIntent | null {
  const text = message.toLowerCase();

  // 先按关键词
  if (text.includes('加入') || text.includes('加课') || text.includes('班级码')) {
    const feature =
      features.find((f) => f.featureId.includes('join')) ??
      syntheticFeature('course.join_by_code', '加入课程', ['classCode']);
    return { kind: 'join_course', feature };
  }
  if (text.includes('搜索') || text.includes('查找')) {
    const feature =
      features.find((f) => f.featureId.includes('search')) ??
      syntheticFeature('page.search', '搜索', ['query']);
    return { kind: 'search', feature };
  }
  if (text.includes('打开') || text.includes('跳转') || text.includes('前往')) {
    const feature =
      features.find((f) => f.featureId.includes('nav')) ??
      syntheticFeature('page.navigate', '打开页面', ['route']);
    return { kind: 'navigate', feature };
  }

  // 回退：Manifest 标题匹配
  const picked = pickFeature(message, features);
  if (!picked) return null;
  if (picked.featureId.includes('join')) {
    return { kind: 'join_course', feature: picked };
  }
  if (picked.featureId.includes('search')) {
    return { kind: 'search', feature: picked };
  }
  if (picked.featureId.includes('nav')) {
    return { kind: 'navigate', feature: picked };
  }
  return { kind: 'generic', feature: picked };
}

function syntheticFeature(
  featureId: string,
  title: string,
  required: string[],
): ManifestFeature {
  return {
    featureId,
    title,
    description: title,
    parameters: { type: 'object', required },
    enabled: true,
    steps: [],
    source: 'auto',
  };
}

function findNode(
  tree: A11yNode[],
  pred: (n: A11yNode) => boolean,
): A11yNode | null {
  return tree.find(pred) ?? null;
}

function alreadyDid(
  history: Array<{ act: AgentAct; ok: boolean }>,
  action: AgentAct['action'],
  uid?: string,
): boolean {
  return history.some(
    (h) =>
      h.ok &&
      h.act.action === action &&
      (uid ? h.act.uid === uid : true),
  );
}

function isSubmitLike(act?: AgentAct): boolean {
  if (!act || act.action !== 'click') return false;
  return /提交|确定|确认|加入|加课|完成/i.test(act.description ?? '');
}

function normalize(value: unknown): string {
  return String(value ?? '').trim();
}

/** v1：无 snapshot 时走整段 Manifest */
function orchestrateManifest(
  request: ChatRequest,
  published: PublishedManifest | null,
): ChatResponse {
  if (!published || published.features.length === 0) {
    return {
      decision: {
        type: 'refuse',
        reason: '当前平台尚无已发布 Manifest',
      },
      reply:
        '当前平台还没有已发布的操作剧本。嵌入端请上传页面快照（a11y），或先在治理台发布后再试。',
    };
  }

  const enabled = published.features.filter((f) => f.enabled);
  const feature = pickFeature(request.message, enabled);

  if (!feature) {
    const names = enabled.map((f) => `「${f.title}」`).join('、');
    return {
      decision: {
        type: 'answer',
        markdown: `我可以协助：${names || '（暂无启用能力）'}`,
        relatedFeatureIds: enabled.map((f) => f.featureId),
      },
      reply: `我没识别到具体操作。当前可执行：${names || '无'}。你可以试试「帮我加入课程，班级码 XXX」。`,
    };
  }

  const args = extractArgs(request.message, feature);
  const missing = missingRequiredParams(feature, args);
  if (missing.length > 0) {
    const decision: RuntimeDecision = {
      type: 'ask',
      question: `请补充参数：${missing.join('、')}`,
      missingParams: missing,
    };
    return {
      decision,
      reply: `好的，准备执行「${feature.title}」。请告诉我${missing
        .map((p) => paramLabel(p))
        .join('、')}。`,
    };
  }

  const confirmRequired = feature.steps.some((s) => s.sensitivity === 'confirm');
  const forbid = feature.steps.some((s) => s.sensitivity === 'forbid');
  if (forbid) {
    return {
      decision: {
        type: 'refuse',
        reason: `能力 ${feature.featureId} 含禁止执行步骤`,
      },
      reply: `「${feature.title}」包含禁止自动执行的步骤，我无法代操作。`,
    };
  }

  const decision: RuntimeDecision = {
    type: 'execute',
    featureId: feature.featureId,
    args,
    steps: feature.steps,
    confirmRequired,
    confirmMessage: confirmRequired
      ? `即将按剧本执行「${feature.title}」，其中含需确认步骤，是否继续？`
      : undefined,
  };

  return {
    decision,
    reply: confirmRequired
      ? `已匹配「${feature.title}」。确认后我将演示并执行页面操作。`
      : `已匹配「${feature.title}」，开始执行。`,
  };
}

function pickFeature(
  message: string,
  features: ManifestFeature[],
): ManifestFeature | null {
  const text = message.toLowerCase();
  let best: { feature: ManifestFeature; score: number } | null = null;

  for (const feature of features) {
    let score = 0;
    const hay =
      `${feature.title} ${feature.description} ${feature.featureId}`.toLowerCase();
    for (const token of tokenize(hay)) {
      if (token.length >= 2 && text.includes(token)) score += 2;
    }
    if (
      feature.featureId.includes('join') &&
      (text.includes('加入') || text.includes('加课') || text.includes('班级码'))
    ) {
      score += 5;
    }
    if (
      feature.featureId.includes('nav') &&
      (text.includes('打开') || text.includes('跳转') || text.includes('前往'))
    ) {
      score += 3;
    }
    if (
      feature.featureId.includes('search') &&
      (text.includes('搜索') || text.includes('查找'))
    ) {
      score += 3;
    }
    if (!best || score > best.score) {
      best = { feature, score };
    }
  }

  if (!best || best.score <= 0) return null;
  return best.feature;
}

function tokenize(text: string): string[] {
  return text
    .split(/[\s/_.\-，。、:：]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function extractArgs(
  message: string,
  feature: ManifestFeature,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const required = getRequiredParams(feature);

  if (required.includes('classCode')) {
    const match =
      message.match(/班级码\s*[:：]?\s*([A-Za-z0-9_-]+)/) ||
      message.match(/class(?:Code)?\s*[=:：]?\s*([A-Za-z0-9_-]+)/i) ||
      message.match(/(\d{4,})/);
    if (match?.[1]) args.classCode = match[1];
  }

  if (required.includes('query')) {
    const match = message.match(/搜索\s*[:：]?\s*(.+)$/);
    if (match?.[1]) args.query = match[1].trim();
  }

  if (required.includes('route') || required.includes('path')) {
    const match = message.match(/打开\s*([/\w-]+)/);
    if (match?.[1]) {
      args.route = match[1];
      args.path = match[1];
    }
  }

  return args;
}

function getRequiredParams(feature: ManifestFeature): string[] {
  const params = feature.parameters;
  if (
    params &&
    typeof params === 'object' &&
    Array.isArray((params as { required?: unknown }).required)
  ) {
    return (params as { required: string[] }).required;
  }
  return [];
}

function missingRequiredParams(
  feature: ManifestFeature,
  args: Record<string, unknown>,
): string[] {
  return getRequiredParams(feature).filter((key) => {
    const value = args[key];
    return value === undefined || value === null || String(value).trim() === '';
  });
}

function paramLabel(key: string) {
  if (key === 'classCode') return '班级码';
  if (key === 'query') return '搜索关键词';
  if (key === 'route' || key === 'path') return '页面路径';
  return key;
}
