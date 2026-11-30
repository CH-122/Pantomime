import type { AgentAct } from '@pantomime/agent-protocol';

/**
 * 敏感操作确认策略（客户端）：
 * - once：仅本步
 * - session：本会话同类操作不再问
 */

export type ConfirmGrant = 'once' | 'session';

/** 风险类别：用于「本会话允许」归组 */
export type RiskClass =
  | 'navigate'
  | 'send'
  | 'delete'
  | 'pay'
  | 'submit'
  | 'hostInvoke'
  | 'execute'
  | 'sensitive';

const SEND_RE =
  /发送|提交|submit|send|发表|发布|下单|确认发送/i;
const DELETE_RE = /删除|移除|清空|注销|delete|remove|unlink/i;
const PAY_RE = /支付|付款|充值|退款|pay|purchase|checkout|billing/i;
const NAV_RE = /跳转|打开页面|进入|前往|navigate|open\s+url/i;
const SUBMIT_RE = /确认|同意|开通|签约|授权|confirm|agree|authorize/i;

export function classifyActRisk(act: AgentAct): RiskClass | null {
  if (act.action === 'navigate') return 'navigate';
  if (act.action === 'hostInvoke') return 'hostInvoke';

  const blob = [
    act.description || '',
    act.hostAction || '',
    act.route || '',
    act.text || '',
  ].join(' ');

  if (DELETE_RE.test(blob)) return 'delete';
  if (PAY_RE.test(blob)) return 'pay';
  if (SEND_RE.test(blob)) return 'send';
  if (act.action === 'click' && NAV_RE.test(blob)) return 'navigate';
  if (act.action === 'click' && SUBMIT_RE.test(blob)) return 'submit';
  if (act.sensitivity === 'confirm') return 'sensitive';
  return null;
}

export function riskClassLabel(risk: RiskClass): string {
  const map: Record<RiskClass, string> = {
    navigate: '页面跳转',
    send: '发送/提交',
    delete: '删除',
    pay: '支付',
    submit: '确认类操作',
    hostInvoke: '宿主动作',
    execute: '剧本执行',
    sensitive: '敏感操作',
  };
  return map[risk];
}

export function buildConfirmMessage(
  act: AgentAct,
  risk: RiskClass,
  serverMessage?: string,
): string {
  if (serverMessage?.trim()) return serverMessage.trim();
  const detail = act.description?.trim() || act.route || act.hostAction || act.action;
  return `即将执行敏感操作（${riskClassLabel(risk)}）：${detail}`;
}

export class SessionConfirmAllowlist {
  private readonly allowed = new Set<RiskClass>();

  has(risk: RiskClass): boolean {
    return this.allowed.has(risk);
  }

  grant(risk: RiskClass) {
    this.allowed.add(risk);
  }

  clear() {
    this.allowed.clear();
  }
}
