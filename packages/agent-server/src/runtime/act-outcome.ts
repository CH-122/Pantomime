import type {
  ActHistoryEntry,
  ActResultStatus,
  AgentAct,
  ChatRequest,
  ChatResponse,
  PageSnapshot,
} from '@pantomime/agent-protocol';

/** 写入类提交（不含向导「下一步/确定」），用于完成核验 */
const SUBMIT_NAME_RE = /提交|保存|save|submit|发表|发布/i;
const ERROR_SIGNAL_RE =
  /失败|错误|无效|必填|不能为空|请填写|请选择|校验|不符合|格式有误|error|invalid|required|failed/i;
const SUCCESS_SIGNAL_RE =
  /成功|已保存|已提交|完成|创建成功|保存成功|提交成功|saved|success|submitted|completed/i;

export function isSubmitLikeAct(act?: AgentAct): boolean {
  if (!act || act.action !== 'click') return false;
  return SUBMIT_NAME_RE.test(act.description ?? '');
}

export function historyStatus(entry?: ActHistoryEntry): ActResultStatus | undefined {
  if (!entry) return undefined;
  if (entry.status) return entry.status;
  return entry.ok ? 'observed' : 'failed';
}

export function lastHistoryEntry(
  request: ChatRequest,
): ActHistoryEntry | undefined {
  const history = request.context?.loop?.history ?? [];
  return history[history.length - 1];
}

/** 根据当前快照粗判提交后页面态 */
export function inferPostSubmitSignals(
  snapshot: PageSnapshot | undefined,
): 'error' | 'success' | 'unclear' {
  if (!snapshot?.tree?.length) return 'unclear';

  const alerts = snapshot.tree.filter(
    (n) => n.role === 'alert' || n.role === 'status',
  );
  for (const n of alerts) {
    const text = `${n.name || ''} ${n.value || ''}`;
    if (ERROR_SIGNAL_RE.test(text)) return 'error';
    if (SUCCESS_SIGNAL_RE.test(text)) return 'success';
  }

  const outline = (snapshot.textOutline ?? []).join('\n');
  if (ERROR_SIGNAL_RE.test(outline)) return 'error';
  if (SUCCESS_SIGNAL_RE.test(outline)) return 'success';

  const names = snapshot.tree
    .slice(0, 80)
    .map((n) => n.name || '')
    .join(' ');
  if (ERROR_SIGNAL_RE.test(names)) return 'error';

  return 'unclear';
}

/**
 * 提交类动作后禁止在无证据时报完成。
 * - 有错误信号 → ask
 * - 仍为 issued / 信号不清 → ask（unknown）
 * - 有成功信号 → 允许 done，并标 completion=verified
 */
export function guardPrematureDone(
  request: ChatRequest,
  response: ChatResponse,
): ChatResponse {
  if (response.decision.type !== 'done') return response;

  const last = lastHistoryEntry(request);
  if (!last || !isSubmitLikeAct(last.act)) return response;

  const status = historyStatus(last);
  if (status === 'verified') {
    if (response.decision.completion) return response;
    return {
      ...response,
      decision: { ...response.decision, completion: 'verified' },
    };
  }

  const signal = inferPostSubmitSignals(request.context?.snapshot);
  if (signal === 'success' && status !== 'failed' && status !== 'issued') {
    return {
      ...response,
      decision: {
        ...response.decision,
        completion: 'verified',
      },
    };
  }

  if (signal === 'error') {
    return {
      decision: {
        type: 'ask',
        question: '提交似乎未通过校验。请查看页上的错误提示，或告诉我如何调整。',
      },
      reply:
        '提交已经点过，但页面上像是还有校验或错误提示。我还不能当成完成；请看一下红字/提示，或告诉我要改什么。',
    };
  }

  // issued 或 unclear：结果未知，禁止自动完成
  return {
    decision: {
      type: 'ask',
      question: '提交操作已发出，但我还不能确认是否成功。页面上是否已显示成功，还是仍有报错？',
    },
    reply:
      '提交类操作已经发出，但我还没有可靠的成功证据，所以先不报完成，避免误报。请看一下结果，或告诉我页面上显示了什么。',
  };
}

/** 提交后根据信号给出决策（不做「点过就算完成」） */
export function ruleDecisionAfterSubmit(params: {
  featureTitle: string;
  args: Record<string, unknown>;
  snapshot: PageSnapshot;
  last: ActHistoryEntry;
}): ChatResponse | null {
  const status = historyStatus(params.last);
  if (status === 'failed') return null;

  const signal = inferPostSubmitSignals(params.snapshot);
  if (signal === 'success') {
    return {
      decision: {
        type: 'done',
        summary: `已完成「${params.featureTitle}」`,
        args: params.args,
        completion: 'verified',
      },
      reply: `「${params.featureTitle}」看起来已经成功。`,
    };
  }
  if (signal === 'error') {
    return {
      decision: {
        type: 'ask',
        question: '提交未通过校验。请根据页上提示补充或修改后告诉我。',
      },
      reply: `「${params.featureTitle}」提交后页面像是还有错误提示，我先停住，避免误报完成。`,
    };
  }

  // issued / unclear：追问，不 done
  if (status === 'issued' || status === 'observed') {
    return {
      decision: {
        type: 'ask',
        question: '提交已执行，请确认是否成功，或说明页上看到的结果。',
      },
      reply: `「${params.featureTitle}」的提交动作已发出，但我还不能确认业务结果。请看一下是否成功，或把页上提示告诉我。`,
    };
  }

  return null;
}
