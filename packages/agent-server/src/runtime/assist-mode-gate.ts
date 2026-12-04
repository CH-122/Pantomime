/**
 * 模糊 how-to 模式闸门：规划路径 vs 协助操作。
 * 仅 turn0、无历史、未选过 assistMode 时触发。
 */

import type { ChatRequest, ChatResponse } from '@pantomime/agent-protocol';

export type AssistMode = 'plan' | 'operate';

const HOW_TO_RE =
  /(怎么|如何|怎样|咋|教我|告诉我).{0,24}(创建|开通|新增|添加|注册|申请|配置|设置|生成|办理)/;
const EXPLICIT_OPERATE_RE =
  /(帮我|代我|替我|直接|给我|马上|立即).{0,12}(创建|开通|新增|添加|点|点击|填|提交)|^(创建|开通|新增).{0,20}$|(点一下|点击).{0,16}/;

export function parseAssistMode(value: unknown): AssistMode | null {
  if (value === 'plan' || value === 'operate') return value;
  if (typeof value !== 'string') return null;
  const t = value.trim().toLowerCase();
  if (t === 'plan' || t === '规划' || t === '规划路径' || t === '只讲步骤') {
    return 'plan';
  }
  if (
    t === 'operate' ||
    t === '操作' ||
    t === '协助操作' ||
    t === '帮我操作' ||
    t === '代操作'
  ) {
    return 'operate';
  }
  return null;
}

/** 从 args / clarification / 当前 message 解析已选模式 */
export function resolveAssistMode(request: ChatRequest): AssistMode | null {
  const args = request.context?.args ?? {};
  const fromArgs = parseAssistMode(args.assistMode);
  if (fromArgs) return fromArgs;

  const clarification =
    typeof args.clarification === 'string' ? args.clarification : '';
  const fromClarification = parseAssistMode(clarification);
  if (fromClarification) return fromClarification;

  // 续跑时 goal 可能带「（用户补充：协助操作）」
  const fromMessage = parseAssistMode(
    extractSupplement(request.message || ''),
  );
  if (fromMessage) return fromMessage;

  return null;
}

function extractSupplement(message: string): string {
  const m = message.match(/（用户补充：([^）]+)）/);
  return m?.[1]?.trim() || '';
}

export function isAmbiguousHowTo(message: string): boolean {
  const text = (message || '').trim();
  if (!text) return false;
  // 去掉续跑补充行再判
  const core = text.replace(/\n（用户补充：[^）]*）\s*$/, '').trim();
  if (!HOW_TO_RE.test(core)) return false;
  if (EXPLICIT_OPERATE_RE.test(core)) return false;
  return true;
}

export function shouldAskAssistMode(request: ChatRequest): boolean {
  if (resolveAssistMode(request)) return false;
  const turn = request.context?.loop?.turn ?? 0;
  if (turn > 0) return false;
  const history = request.context?.loop?.history ?? [];
  if (history.length > 0) return false;
  return isAmbiguousHowTo(request.message || '');
}

export function buildAssistModeAskResponse(): ChatResponse {
  const question =
    '你是想「看操作路径说明」，还是「由我协助在页面上操作」？';
  return {
    decision: {
      type: 'ask',
      question,
      choices: [
        { id: 'plan', label: '规划路径' },
        { id: 'operate', label: '协助操作' },
      ],
    },
    reply: question,
  };
}
