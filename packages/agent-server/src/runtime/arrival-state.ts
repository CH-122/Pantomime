/**
 * 到达稳态：路由精确命中，或快照已呈现与目标一致的创建/编辑表单。
 */

import type {
  A11yNode,
  KnowledgeAgentProjection,
  PageSnapshot,
} from '@pantomime/agent-protocol';
import { inferMutationMode } from '../llm/mutation-mode';

const CREATE_ENTRY_RE = /创建|新增|添加|开通|新建|申请/;
const SUBMIT_RE = /提交|确认|保存|完成|确定|生成|创建/;
const INPUT_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'listbox',
]);

/**
 * 创建/新增目标下，当前快照是否已打开可填表单（含同路由弹层）。
 * 通用启发式，不绑宿主业务词表。
 */
export function detectTargetFormOpen(
  snapshot: PageSnapshot | undefined,
  goal: string,
): boolean {
  if (!snapshot?.tree?.length) return false;
  const mode = inferMutationMode(goal);
  if (mode !== 'create' && mode !== 'unknown') {
    // 非新增也可用「多输入 + 提交」弱判定，但更严
    return detectGenericFormOpen(snapshot.tree);
  }

  const tree = snapshot.tree;
  const inputs = tree.filter(
    (n) =>
      !n.states?.includes('disabled') &&
      (INPUT_ROLES.has(n.role) ||
        Boolean(n.value !== undefined && n.role !== 'button')),
  );
  const visibleInputs = inputs.filter((n) => !n.hiddenUntilHover);
  if (visibleInputs.length < 1) return false;

  const submits = tree.filter(
    (n) =>
      (n.clickable || n.category === 'action' || n.role === 'button') &&
      !n.states?.includes('disabled') &&
      SUBMIT_RE.test((n.name || '').trim()),
  );
  if (submits.length < 1) return false;

  // 创建态：有输入+提交即可；若页面仍只有列表「创建」短按钮而无表单区，inputs 通常很少
  // 至少 2 个可填字段，或 1 个字段 + 明确创建标题
  const titleHit = CREATE_ENTRY_RE.test(snapshot.title || '');
  if (visibleInputs.length >= 2) return true;
  if (visibleInputs.length >= 1 && titleHit) return true;

  // dialog/form 角色内有输入
  const inDialog = visibleInputs.some((n) => {
    const depth = n.depth ?? 0;
    return depth >= 2;
  });
  return inDialog && visibleInputs.length >= 1 && submits.length >= 1;
}

function detectGenericFormOpen(tree: A11yNode[]): boolean {
  const inputs = tree.filter(
    (n) =>
      !n.hiddenUntilHover &&
      !n.states?.includes('disabled') &&
      INPUT_ROLES.has(n.role),
  );
  const submits = tree.filter(
    (n) =>
      (n.clickable || n.role === 'button') &&
      SUBMIT_RE.test((n.name || '').trim()),
  );
  return inputs.length >= 2 && submits.length >= 1;
}

export function hasArrivedAtTarget(
  prior: KnowledgeAgentProjection | null | undefined,
): boolean {
  return prior?.onTargetRoute === true || prior?.onTargetForm === true;
}

/**
 * 按快照补强到达态：打开表单则清 entryHints，并标记 onTargetForm。
 */
export function applyArrivalOverride(
  prior: KnowledgeAgentProjection | null,
  snapshot: PageSnapshot | undefined,
  goal: string,
): KnowledgeAgentProjection | null {
  if (!prior) return null;
  const formOpen = detectTargetFormOpen(snapshot, goal);
  if (!formOpen && prior.onTargetRoute !== true) return prior;

  if (prior.onTargetRoute === true && !formOpen) {
    // 路由已命中：仍清入口，避免再导航
    if (!prior.entryHints?.length && !prior.onTargetForm) return prior;
    return {
      ...prior,
      entryHints: [],
      onTargetForm: prior.onTargetForm,
      steps: rewriteStepsArrived(prior.steps),
    };
  }

  return {
    ...prior,
    onTargetForm: formOpen || prior.onTargetForm,
    // 表单已开：视同到达，停止入口导航
    onTargetRoute: prior.onTargetRoute === true || formOpen,
    entryHints: [],
    steps: rewriteStepsArrived(prior.steps),
  };
}

function rewriteStepsArrived(
  steps: KnowledgeAgentProjection['steps'],
): KnowledgeAgentProjection['steps'] {
  if (!steps?.length) return steps;
  return steps.map((s) => {
    if (s.kind !== 'entry' && s.kind !== 'module') return s;
    return {
      ...s,
      note: '已在目标页/表单内，勿再点击列表入口或返回；改为填写或追问缺参。',
    };
  });
}

/**
 * 已到达时：若模型仍输出 navigate / 再点「创建」入口 → 改为缺参 ask。
 */
export function guardPostArrivalNavigation(
  prior: KnowledgeAgentProjection | null | undefined,
  response: import('@pantomime/agent-protocol').ChatResponse,
  goal: string,
  snapshot?: PageSnapshot,
): import('@pantomime/agent-protocol').ChatResponse {
  const arrived =
    hasArrivedAtTarget(prior) || detectTargetFormOpen(snapshot, goal);
  if (!arrived) return response;
  if (response.decision.type !== 'act') return response;

  const act = response.decision.act;
  const desc = (act.description || '').trim();
  const isNav =
    act.action === 'navigate' ||
    (act.action === 'click' &&
      (/进入|前往|打开|跳转|导航/.test(desc) || CREATE_ENTRY_RE.test(desc)));

  if (!isNav) return response;

  const question =
    '创建页面已打开。请告诉我还缺的信息（如名称、选项、金额等）；确认后我再继续。';
  return {
    decision: {
      type: 'ask',
      question,
      missingParams: ['formFields'],
    },
    reply: question,
  };
}

/** 无图谱先验时，仅凭表单信号构造到达投影，供 prompt / 守卫使用 */
export function syntheticArrivalPrior(
  platformId: string,
  snapshot: PageSnapshot | undefined,
  goal: string,
): KnowledgeAgentProjection | null {
  if (!detectTargetFormOpen(snapshot, goal)) return null;
  return {
    platformId,
    version: 'runtime-arrival',
    onTargetRoute: true,
    onTargetForm: true,
    entryHints: [],
    features: [],
    answerSnippets: [],
    steps: [
      {
        order: 1,
        kind: 'action',
        featureId: 'runtime-form',
        title: '填写当前表单',
        note: '表单已打开，禁止再导航或点列表创建入口；缺参则 ask。',
      },
    ],
  };
}
