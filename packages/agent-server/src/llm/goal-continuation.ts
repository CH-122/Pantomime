import type {
  GoalContinuationMode,
  GoalContinuationRequest,
  GoalContinuationResponse,
} from '@pantomime/agent-protocol';

/**
 * ask/追问停住后：判 continue / new_goal。
 * 关键点：有追问 ≠ 下一句一定是答追问；用户完全可以另开任务。
 */
export function buildGoalContinuationSystemPrompt(): string {
  return `你是网页操作助手的「任务承接」分类器。助手可能刚向用户追问（缺参、确认、选方向等），任务因此暂停。现在要根据用户【当前这句话】判断：

- continue：这句话是在回答上一问 / 补充原任务参数 / 对原任务做确认或否定 / 选择变更形态（新增、替换等），语义仍承接 previousGoal（及 previousQuestion）。
- new_goal：这句话开启了另一个独立目标，或话题/操作对象已切换——即使用户没有先结束旧任务，也一律判 new_goal。

硬约束：
1. 「助手追问过」不能默认当成「用户在答追问」。必须看当前 message 的语义是否真的在答。
2. 若当前话可以独立成一个完整操作指令，且与 previousGoal / previousQuestion 指向不同对象或不同事项 → new_goal。
3. 仅当明显是短确认、选项、或直接填上一问所缺信息时 → continue。
4. 拿不准时优先 new_goal，避免把新任务吞进旧闭环。
5. 禁止依赖具体产品/业务词表；按语义与指代关系判断。
6. 不要输出动作规划。

只输出 JSON：
{
  "mode": "continue" | "new_goal",
  "confidence": 0.0到1.0,
  "reason": "一句中文理由"
}`;
}

export function buildGoalContinuationUserPayload(
  request: GoalContinuationRequest,
): string {
  return JSON.stringify({
    message: request.message,
    previousGoal: request.previousGoal,
    previousQuestion: request.previousQuestion ?? null,
    hadPendingAsk: Boolean(request.previousQuestion?.trim()),
    conversation: (request.conversation ?? []).slice(-6),
  });
}

/**
 * 无 LLM 时的形态兜底：只认句式/长度，不含业务名词。
 * 有追问时更偏向 new_goal：短确认才 continue。
 */
export function classifyGoalContinuationByRules(
  request: GoalContinuationRequest,
): GoalContinuationResponse {
  const text = request.message.trim();
  const hadAsk = Boolean(request.previousQuestion?.trim());

  if (!text) {
    return {
      mode: 'continue',
      confidence: 0.35,
      reason: '空消息，保持原任务',
      source: 'rules',
    };
  }

  if (
    /^(是|否|对|好|好的|可以|行|确定|取消|继续|不用了|不用|替换|新增|修改|删除|全部替换|就这个|用这个)([的了吧啊呢]?|[，,。.!！]?)*$/u.test(
      text,
    )
  ) {
    return {
      mode: 'continue',
      confidence: 0.86,
      reason: '短确认/选项答复',
      source: 'rules',
    };
  }

  if (/把.+?(改成|改为|修改|换成|设为|调整为|改到)/u.test(text)) {
    return {
      mode: 'new_goal',
      confidence: 0.9,
      reason: '完整「把…改…」指令，视为新任务',
      source: 'rules',
    };
  }

  if (
    /^(帮我|请帮|麻烦|打开|前往|跳转|进入|另外|换个|重新)/u.test(text) &&
    text.length >= 10
  ) {
    return {
      mode: 'new_goal',
      confidence: 0.84,
      reason: '祈使开场的新指令',
      source: 'rules',
    };
  }

  // 有未答复追问时：除极短确认外，默认不当作答追问
  if (hadAsk) {
    if (text.length <= 6) {
      return {
        mode: 'continue',
        confidence: 0.6,
        reason: '有追问且极短，暂按补充',
        source: 'rules',
      };
    }
    return {
      mode: 'new_goal',
      confidence: 0.7,
      reason: '有未结追问但当前话不像在答，开新任务',
      source: 'rules',
    };
  }

  if (text.length <= 8) {
    return {
      mode: 'continue',
      confidence: 0.68,
      reason: '极短答复，视为补充',
      source: 'rules',
    };
  }

  if (text.length >= 16) {
    return {
      mode: 'new_goal',
      confidence: 0.62,
      reason: '较长完整句，默认新任务',
      source: 'rules',
    };
  }

  return {
    mode: 'new_goal',
    confidence: 0.55,
    reason: '不确定，优先新任务',
    source: 'rules',
  };
}

export function parseGoalContinuationMode(
  raw: unknown,
): GoalContinuationMode | null {
  const v = String(raw || '').trim();
  if (v === 'continue' || v === 'new_goal') return v;
  return null;
}

/** 低置信 continue 不可靠 → 改 new_goal，避免吞任务 */
export function applyContinuationConfidenceGuard(
  result: GoalContinuationResponse,
): GoalContinuationResponse {
  if (result.mode === 'continue' && result.confidence < 0.55) {
    return {
      ...result,
      mode: 'new_goal',
      reason: `${result.reason}（低置信，改开新任务）`,
    };
  }
  return result;
}
