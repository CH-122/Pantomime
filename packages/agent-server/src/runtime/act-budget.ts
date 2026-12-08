import type {
  AgentAct,
  AgentLoopState,
  ChatResponse,
} from '@pantomime/agent-protocol';

/**
 * 整轮任务最大 act 轮数。
 * 经验：跨页进入目标并改一项约 12～20 步有效操作；含失败重试、enrich、确认框，
 * 32 足够跑完一条主路径且不会拖成超长空转。
 */
export const MAX_TURNS = 32;

/**
 * 同一探索目标连续尝试上限（uid / parentUid / 同描述）。
 * 同一控件 hover→无效 click 循环 3～4 次通常已无信息增益；再高只会烧全局预算。
 */
export const MAX_EXPLORE_STREAK = 4;

export function exploreKey(act: AgentAct): string {
  if (act.uid) return `uid:${act.uid}`;
  const parent =
    act.args && typeof act.args.parentUid === 'string'
      ? act.args.parentUid
      : '';
  if (parent) return `parent:${parent}:${act.action}`;
  const desc = (act.description || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return `desc:${act.action}:${desc}`;
}

/** history 末尾连续同一 exploreKey 的次数 */
export function sameTargetExploreStreak(
  history: AgentLoopState['history'] | undefined,
): number {
  if (!history?.length) return 0;
  const lastKey = exploreKey(history[history.length - 1]!.act);
  let n = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (exploreKey(history[i]!.act) !== lastKey) break;
    n += 1;
  }
  return n;
}

export function budgetExceededResponse(turn: number): ChatResponse | null {
  if (turn < MAX_TURNS) return null;
  return {
    decision: { type: 'done', summary: '已达最大操作步数' },
    reply: '这轮操作步数已达上限。你可以再描述一下目标或当前页面情况，我继续。',
  };
}

export function exploreStreakExceededResponse(
  loop: AgentLoopState | undefined,
): ChatResponse | null {
  const streak = sameTargetExploreStreak(loop?.history);
  if (streak >= MAX_EXPLORE_STREAK) {
    const last = loop?.history?.[loop.history.length - 1]?.act;
    const hint =
      last?.description?.trim() ||
      (last?.uid ? `控件 ${last.uid}` : '同一区域');
    return {
      decision: {
        type: 'ask',
        question: `我在「${hint}」已连续尝试 ${streak} 次仍未推进。请确认页面是否已打开正确编辑区，或换个说法告诉我下一步（例如直接说要点哪个按钮）。`,
      },
      reply: `我在同一处已经尝试了 ${streak} 次，先停一下探索，避免原地打转。请看一眼页面，或告诉我更具体的下一步。`,
    };
  }
  return exploreSpinExceededResponse(loop);
}

/**
 * 在少数几个入口间轮询空转（开面板→等→再开→悬停），
 * 即使 uid 每次不同，也要止损。
 */
export function exploreSpinExceededResponse(
  loop: AgentLoopState | undefined,
): ChatResponse | null {
  const recent = (loop?.history ?? []).slice(-8);
  if (recent.length < 6) return null;

  const exploreOnly = recent.every((h) => {
    const a = h.act.action;
    return a === 'click' || a === 'hover' || a === 'waitFor';
  });
  if (!exploreOnly) return null;

  const keys = recent.map((h) => exploreKey(h.act));
  const unique = new Set(keys);
  const waitCount = recent.filter((h) => h.act.action === 'waitFor').length;
  const hoverCount = recent.filter((h) => h.act.action === 'hover').length;

  // 6～8 步里只在 ≤4 个目标间打转，或 wait/hover 过多
  if (unique.size > 4 && waitCount < 3 && hoverCount < 3) return null;

  return {
    decision: {
      type: 'ask',
      question:
        '我反复打开/展开选择器仍没选中目标值。请看下面板是否已打开：若已打开，直接告诉我要点的年份/月份/日期文案；或改用可输入的日期格式（如 2024-08）。',
    },
    reply:
      '我在开面板和展开选项之间打转太久了，先停一下。请看一眼选择器是否已弹出，并告诉我要点哪一项，或改说具体日期格式。',
  };
}
