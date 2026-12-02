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
          markdown:
            '我主要帮你理解当前页并代为操作。可以问「当前页有什么」，或直接说想做的事。',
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
    // 无匹配 Manifest：不要把「操作目标」答成整页清单（易误导）
    const names = enabled.map((f) => `「${f.title}」`).join('、');
    return {
      decision: {
        type: 'ask',
        question: names
          ? `规则引擎无法理解该操作。已发布能力：${names}。请换种说法，或确认模型服务可用后再试。`
          : '规则引擎无法完成该操作。请确认模型服务可用，或先发布相关能力后再试。',
      },
      reply:
        '这一步需要模型来理解并操作页面；本地规则兜底没法替你改页面内容。请检查模型配置后重试。',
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
        .map((p) => paramLabelsFor(intent.feature, p).slice(-1)[0] || p)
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

  const next = planNextAct(intent.feature, snapshot, args, history);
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

/**
 * 无 LLM 时的通用单步：只靠 Manifest 标题/参数名与 a11y 结构，
 * 不内置某一宿主业务剧本。
 */
function planNextAct(
  feature: ManifestFeature,
  snapshot: PageSnapshot,
  args: Record<string, unknown>,
  history: Array<{ act: AgentAct; ok: boolean }>,
): { act: AgentAct; reply: string } | null {
  const route = String(args.route ?? args.path ?? '');
  if (route && !history.some((h) => h.act.action === 'navigate' && h.ok)) {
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

  for (const [key, raw] of Object.entries(args)) {
    if (key === 'route' || key === 'path') continue;
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const text = String(raw).trim();
    if (!text) continue;
    const box = findFillTarget(snapshot.tree, key, feature, text);
    if (!box) continue;
    if (normalize(box.value) === normalize(text)) continue;
    if (alreadyDid(history, 'fill', box.uid)) continue;
    return {
      act: {
        action: 'fill',
        uid: box.uid,
        text,
        description: `填写「${box.name || key}」`,
        sensitivity: 'none',
      },
      reply: `在「${box.name || key}」填入内容`,
    };
  }

  const click = findClickTarget(snapshot.tree, feature, history);
  if (click) {
    const submitish = isSubmitLikeName(click.name || '');
    return {
      act: {
        action: 'click',
        uid: click.uid,
        description: `点击「${click.name}」`,
        sensitivity: submitish ? 'confirm' : 'none',
      },
      reply: `点击「${click.name}」`,
    };
  }

  return null;
}

interface DetectedIntent {
  feature: ManifestFeature;
}

/** 仅匹配已发布 Manifest；无宿主关键词分支、不合成假能力 */
function detectIntent(
  message: string,
  features: ManifestFeature[],
): DetectedIntent | null {
  const picked = pickFeature(message, features);
  if (!picked) return null;
  return { feature: picked };
}

function findFillTarget(
  tree: A11yNode[],
  paramKey: string,
  feature: ManifestFeature,
  expected: string,
): A11yNode | null {
  const labels = paramLabelsFor(feature, paramKey).map((s) => s.toLowerCase());
  const scored = tree
    .filter(
      (n) =>
        (n.role === 'textbox' || n.role === 'combobox') &&
        !n.states?.includes('disabled'),
    )
    .map((n) => {
      const name = (n.name || '').toLowerCase();
      let score = 0;
      for (const label of labels) {
        if (label && name.includes(label)) score += 8;
      }
      if (!normalize(n.value) || normalize(n.value) !== normalize(expected)) {
        score += 1;
      }
      return { n, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored[0]) return scored[0].n;
  // 无标签命中时：取第一个空/未对齐的输入框（弱兜底）
  return (
    tree.find(
      (n) =>
        n.role === 'textbox' &&
        !n.states?.includes('disabled') &&
        normalize(n.value) !== normalize(expected),
    ) ?? null
  );
}

function findClickTarget(
  tree: A11yNode[],
  feature: ManifestFeature,
  history: Array<{ act: AgentAct; ok: boolean }>,
): A11yNode | null {
  const tokens = tokenize(
    `${feature.title} ${feature.description} ${feature.featureId}`,
  ).filter((t) => t.length >= 2);
  const tried = new Set(
    history.map((h) => h.act.uid).filter((u): u is string => Boolean(u)),
  );
  const scored = tree
    .filter(
      (n) =>
        n.uid &&
        !tried.has(n.uid) &&
        !n.states?.includes('disabled') &&
        (n.clickable ||
          n.role === 'button' ||
          n.role === 'link' ||
          n.category === 'action'),
    )
    .map((n) => {
      const name = (n.name || '').toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (name.includes(t.toLowerCase())) score += 3;
      }
      if (isSubmitLikeName(n.name || '')) score += 2;
      if ((n.name || '').length > 0 && (n.name || '').length <= 16) score += 1;
      return { n, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored[0]?.n ?? null;
}

function paramLabelsFor(feature: ManifestFeature, key: string): string[] {
  const labels = [key];
  const props = (
    feature.parameters as
      | { properties?: Record<string, { title?: unknown }> }
      | undefined
  )?.properties;
  const title = props?.[key]?.title;
  if (typeof title === 'string' && title.trim()) labels.push(title.trim());
  return labels;
}

function isSubmitLikeName(name: string): boolean {
  return /提交|确定|确认|完成|submit|confirm|ok/i.test(name);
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
  return isSubmitLikeName(act.description ?? '');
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
      reply: `我没识别到具体操作。当前可执行：${names || '无'}。请用能力名称或目标描述再说一次。`,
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
        .map((p) => paramLabelsFor(feature, p).slice(-1)[0] || p)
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

/** 按 Manifest 参数名/title 从用户话里抽值，不绑某一业务字段话术 */
function extractArgs(
  message: string,
  feature: ManifestFeature,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const required = getRequiredParams(feature);

  for (const key of required) {
    for (const label of paramLabelsFor(feature, key)) {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = message.match(
        new RegExp(`${escaped}\\s*[=:：]?\\s*([\\w/-]+)`, 'i'),
      );
      if (match?.[1]) {
        args[key] = match[1];
        break;
      }
    }
  }

  if (
    (required.includes('route') || required.includes('path')) &&
    args.route === undefined &&
    args.path === undefined
  ) {
    const match = message.match(/\/[\w/-]+/);
    if (match?.[0]) {
      args.route = match[0];
      args.path = match[0];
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

