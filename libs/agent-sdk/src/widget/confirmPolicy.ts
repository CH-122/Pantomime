import type { AgentAct } from '@pantomime/agent-protocol';

/**
 * 敏感操作确认策略（客户端）：
 * - once：仅本步
 * - session：本会话同类（含捆绑类）不再问；写入 sessionStorage，跨页重挂仍有效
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
  | 'sensitive';

const SEND_RE = /发送|提交|submit|send|发表|发布|下单|确认发送|确认提交/i;
const DELETE_RE = /删除|移除|清空|注销|delete|remove|unlink/i;
const PAY_RE = /支付|付款|充值|退款|pay|purchase|checkout|billing/i;
/** 真跳转/换页；不含「打开编辑」「进入卡片」这类页内探索 */
const NAV_RE =
  /跳转|打开页面|打开链接|前往|新(窗口|标签|页面)|navigate|open\s+url|外链/i;
/** 契约/授权类；不用裸「确认/确定」（表单里太常见） */
const SUBMIT_RE =
  /同意|开通|签约|授权|确认提交|确认发送|确认下单|agree|authorize|开通服务/i;

/** 本会话允许仅放行同类；不再捆绑 navigate↔sensitive / send↔submit */
const GRANT_BUNDLES: Record<RiskClass, readonly RiskClass[]> = {
  navigate: ['navigate'],
  sensitive: ['sensitive'],
  send: ['send'],
  submit: ['submit'],
  delete: ['delete'],
  pay: ['pay'],
  hostInvoke: ['hostInvoke'],
};

const ALL_RISKS: readonly RiskClass[] = [
  'navigate',
  'send',
  'delete',
  'pay',
  'submit',
  'hostInvoke',
  'sensitive',
];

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
    sensitive: '敏感操作',
  };
  return map[risk];
}

/** 展示「本会话允许」后实际放行的类别文案 */
export function riskGrantLabel(risk: RiskClass): string {
  const bundle = GRANT_BUNDLES[risk];
  if (bundle.length <= 1) return riskClassLabel(risk);
  return bundle.map(riskClassLabel).join('、');
}

export function buildConfirmMessage(
  act: AgentAct,
  risk: RiskClass,
  serverMessage?: string,
): string {
  if (serverMessage?.trim()) return serverMessage.trim();
  const detail =
    act.description?.trim() || act.route || act.hostAction || act.action;
  const parts = [`即将执行敏感操作（${riskClassLabel(risk)}）：${detail}`];
  if (act.action) parts.push(`动作=${act.action}`);
  if (act.uid) parts.push(`对象=#${act.uid}`);
  if (act.route) parts.push(`路由=${act.route}`);
  if (act.hostAction) parts.push(`宿主=${act.hostAction}`);
  if (act.text != null && String(act.text).trim()) {
    const t = String(act.text);
    parts.push(`参数=${t.length > 24 ? `${t.slice(0, 24)}…` : t}`);
  }
  return parts.join(' · ');
}

function storageKey(platformId: string, sessionId: string): string {
  return `pantomime:confirm-allow:${platformId}:${sessionId}`;
}

function isRiskClass(value: unknown): value is RiskClass {
  return (
    typeof value === 'string' &&
    (ALL_RISKS as readonly string[]).includes(value)
  );
}

export interface SessionConfirmAllowlistOptions {
  platformId: string;
  sessionId: string;
}

/**
 * 本会话敏感操作白名单。
 * grant 会按捆绑写入，并持久化到 sessionStorage（同标签跨页重挂可恢复）。
 */
export class SessionConfirmAllowlist {
  private readonly allowed = new Set<RiskClass>();
  private readonly platformId: string;
  private sessionId: string;

  constructor(options: SessionConfirmAllowlistOptions) {
    this.platformId = options.platformId;
    this.sessionId = options.sessionId;
    this.hydrate();
  }

  has(risk: RiskClass): boolean {
    return this.allowed.has(risk);
  }

  grant(risk: RiskClass) {
    for (const item of GRANT_BUNDLES[risk]) {
      this.allowed.add(item);
    }
    this.persist();
  }

  clear() {
    this.allowed.clear();
    this.persist();
  }

  /** 换 session 时调用：丢掉旧白名单，加载新 session 缓存 */
  rebind(sessionId: string) {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.allowed.clear();
    this.hydrate();
  }

  private hydrate() {
    try {
      const raw = sessionStorage.getItem(
        storageKey(this.platformId, this.sessionId),
      );
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (isRiskClass(item)) this.allowed.add(item);
      }
    } catch {
      /* ignore */
    }
  }

  private persist() {
    try {
      const key = storageKey(this.platformId, this.sessionId);
      if (this.allowed.size === 0) {
        sessionStorage.removeItem(key);
        return;
      }
      sessionStorage.setItem(key, JSON.stringify([...this.allowed]));
    } catch {
      /* ignore */
    }
  }
}
