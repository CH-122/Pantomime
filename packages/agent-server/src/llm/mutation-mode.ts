import type {
  A11yNode,
  AgentAct,
  ChatRequest,
  ChatResponse,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

/**
 * 用户目标的变更形态（通用 UI 语义，非业务域特例）。
 * create：新增一条；update：改已有；delete：删已有；unknown：未识别。
 */
export type MutationMode = 'create' | 'update' | 'delete' | 'unknown';

/** 目标侧：表达「要新增」的通用说法（含「语言加 js」这类省略「添」的说法） */
const GOAL_CREATE =
  /新增|添加|加上|加入|加一条|加一项|加一个|加个|加条|加点|创建|新建|增加|加\s*[A-Za-z0-9]|[\u4e00-\u9fff]加(?:\s*[A-Za-z0-9]|[\u4e00-\u9fff])|\badd\b|\bcreate\b|\binsert\b|\bnew\b/i;
/** 目标侧：表达「改已有」（含替换/完善/重写整段） */
const GOAL_UPDATE =
  /修改|更改|编辑|改成|改为|更新|换成|替换|全部替换|覆盖|重写|完善|润色|改写|把.+改|edit|update|change|modify|rename|replace/i;
/** 目标侧：表达「删除」 */
const GOAL_DELETE =
  /删除|移除|去掉|删掉|清除一条|delete|remove/i;

/** 控件名：新增类入口（含「添加（语言/技能）」） */
const CTRL_CREATE =
  /添加|新增|新建|创建|\+|＋|plus|add|create|new(?!\s*page)/i;
/** 控件名：编辑类 */
const CTRL_UPDATE = /编辑|修改|更改|改|edit|modify|update|pencil/i;
/** 控件名：删除类 */
const CTRL_DELETE = /删除|移除|删|delete|remove|trash/i;

export function inferMutationMode(goal: string): MutationMode {
  const g = goal || '';
  // 同时出现时：更具体的「把 A 改成 B」优先 update；「新增/添加」优先 create
  const wantsCreate = GOAL_CREATE.test(g);
  const wantsUpdate = GOAL_UPDATE.test(g);
  const wantsDelete = GOAL_DELETE.test(g);

  if (wantsDelete && !wantsCreate) return 'delete';
  if (wantsCreate && !wantsUpdate) return 'create';
  if (wantsCreate && wantsUpdate) {
    // 「添加一项 js 精通」含添加；「把 html 改成 js」是 update
    if (/把.+改|改成|改为|换成/.test(g)) return 'update';
    return 'create';
  }
  if (wantsUpdate) return 'update';
  return 'unknown';
}

export function mutationModeLabel(mode: MutationMode): string {
  if (mode === 'create') return '新增';
  if (mode === 'update') return '编辑/修改';
  if (mode === 'delete') return '删除';
  return '操作';
}

/** 控件文案是否符合目标变更形态 */
export function controlFitsMutationMode(
  mode: MutationMode,
  controlName: string,
): boolean {
  if (mode === 'unknown') return true;
  const n = controlName || '';
  if (mode === 'create') return CTRL_CREATE.test(n);
  if (mode === 'update') return CTRL_UPDATE.test(n) || CTRL_CREATE.test(n);
  if (mode === 'delete') return CTRL_DELETE.test(n);
  return true;
}

/** 控件会与目标形态冲突（例如要新增却点编辑） */
export function controlConflictsMutationMode(
  mode: MutationMode,
  controlName: string,
): boolean {
  if (mode === 'unknown') return false;
  const n = controlName || '';
  if (mode === 'create') {
    // 编辑/删除已有项不能用来「冒充新增」
    if (CTRL_CREATE.test(n)) return false;
    return CTRL_UPDATE.test(n) || CTRL_DELETE.test(n);
  }
  if (mode === 'delete') {
    if (CTRL_DELETE.test(n)) return false;
    return CTRL_UPDATE.test(n);
  }
  if (mode === 'update') {
    // 纯新增入口在「修改」目标下不直接判冲突（有时新建替代），但降权在 explore 里做
    return false;
  }
  return false;
}

/**
 * 若模型要点的控件与变更形态冲突：改点合规入口，或 ask（禁止用编辑凑合新增）。
 * create 下若以「已有同名、无需修改」收工 → 改为 ask，禁止把编辑当新增。
 */
export function applyMutationModeGuard(
  request: ChatRequest,
  intent: RouteIntent,
  response: ChatResponse,
): ChatResponse {
  if (intent !== 'operate') return response;

  const mode = inferMutationMode(request.message);
  if (mode === 'unknown') return response;

  if (
    mode === 'create' &&
    (response.decision.type === 'done' || response.decision.type === 'answer')
  ) {
    const summary =
      response.decision.type === 'done' ? response.decision.summary || '' : '';
    const text = `${response.reply || ''} ${summary}`;
    if (
      /已有|已显示|已经存在|已是|无需(再)?(改|修改)|不用(再)?(改|修改)|不必(再)?(改|修改)|无需再修改/.test(
        text,
      )
    ) {
      return {
        decision: {
          type: 'ask',
          question:
            '目标是「新增」。页面上似乎已有同名条目。请确认：要再新增一条，还是改为修改已有？我不会自行用编辑代替新增。',
        },
        reply:
          '你要的是新增。我看到可能已有同名内容，先停住请你确认，避免把编辑当成新增。',
      };
    }
  }

  if (response.decision.type !== 'act') return response;

  const act = response.decision.act;
  // 仅拦截会改数据的 click；hover 揭开区域仍允许
  if (act.action !== 'click') return response;

  const name = resolveActControlName(request, act);
  const intentBlob = `${name} ${act.description || ''}`;
  if (!controlConflictsMutationMode(mode, intentBlob)) return response;

  const tree = request.context?.snapshot?.tree ?? [];
  const tried = new Set(
    (request.context?.loop?.history ?? [])
      .map((h) => h.act.uid)
      .filter((u): u is string => Boolean(u)),
  );
  if (act.uid) tried.add(act.uid);

  const alt = findFittingControl(tree, tried, mode);
  if (alt) {
    const nextAction =
      alt.hiddenUntilHover &&
      !(request.context?.loop?.history ?? []).some(
        (h) => h.act.uid === alt.uid && h.act.action === 'hover' && h.ok,
      )
        ? 'hover'
        : 'click';
    const label = mutationModeLabel(mode);
    return {
      decision: {
        type: 'act',
        act: {
          action: nextAction,
          uid: alt.uid,
          description:
            nextAction === 'hover'
              ? `目标是${label}，先揭开「${alt.name}」`
              : `目标是${label}，点击「${alt.name}」`,
          sensitivity: 'none',
          args: alt.parentUid ? { parentUid: alt.parentUid } : undefined,
        },
        args: request.context?.args ?? {},
      },
      reply: `你的目标是${label}，我改去用「${alt.name}」，避免误改已有数据。`,
    };
  }

  const label = mutationModeLabel(mode);
  const shown = name || act.description || '编辑类入口';
  return {
    decision: {
      type: 'ask',
      question: `当前目标是「${label}」，但我没找到对应的入口（刚才候选更像「${shown}」，继续点可能会改到已有内容）。请指出${label}按钮在哪，或说明是否改为修改已有。`,
    },
    reply: `按你的意图应先找到「${label}」，而不是用「${shown}」去改已有数据。我暂时停住了，请指一下正确入口。`,
  };
}

/** explore 打分：符合形态加分，冲突强扣分 */
export function mutationScoreDelta(
  mode: MutationMode,
  controlName: string,
): number {
  if (mode === 'unknown') return 0;
  if (controlFitsMutationMode(mode, controlName)) return 16;
  if (controlConflictsMutationMode(mode, controlName)) return -20;
  if (mode === 'update' && CTRL_CREATE.test(controlName)) return -4;
  return 0;
}

function resolveActControlName(
  request: ChatRequest,
  act: AgentAct,
): string {
  if (!act.uid) return act.description || '';
  const tree = request.context?.snapshot?.tree ?? [];
  const node = tree.find((n) => n.uid === act.uid);
  if (node?.name) return node.name;
  const regions = request.context?.snapshot?.regions ?? [];
  for (const r of regions) {
    for (const a of r.actions ?? []) {
      if (a.uid === act.uid) return a.name;
    }
  }
  return act.description || '';
}

function findFittingControl(
  tree: A11yNode[],
  tried: Set<string>,
  mode: MutationMode,
): A11yNode | null {
  const scored = tree
    .filter((n) => n.uid && !tried.has(n.uid))
    .filter(
      (n) =>
        n.clickable ||
        n.category === 'action' ||
        n.role === 'button' ||
        n.role === 'link' ||
        n.hiddenUntilHover,
    )
    .filter((n) => controlFitsMutationMode(mode, n.name || ''))
    .map((n) => {
      let s = 10;
      if (!n.hiddenUntilHover) s += 6;
      if ((n.name || '').length <= 16) s += 4;
      return { n, s };
    })
    .sort((a, b) => b.s - a.s);
  return scored[0]?.n ?? null;
}
