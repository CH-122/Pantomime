import {
  createElement,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactElement,
} from 'react';
import type {
  AgentAct,
  AgentEmbedOptions,
  RuntimeDecision,
} from '@pantomime/agent-protocol';
import { scanA11yTree } from '../a11y/scanA11yTree';
import {
  mergeRegionsIntoSnapshot,
  scanPageRegions,
} from '../a11y/scanPageRegions';
import { postChat } from '../chat/client';
import { UiExecutor } from '../executor/uiExecutor';
import type { PageRegion } from '@pantomime/agent-protocol';
import './styles.css';

interface ChatMessage {
  id: string;
  role: 'user' | 'bot' | 'system';
  text: string;
}

export interface AgentWidgetProps extends AgentEmbedOptions {
  /** 挂载后默认展开 */
  defaultOpen?: boolean;
}

function newId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** Shadow DOM 内以 CSS 为准；仅保留定位兜底，避免宿主/内联互相打架 */
const panelStyle: CSSProperties = {
  pointerEvents: 'auto',
};

const fabStyle: CSSProperties = {
  pointerEvents: 'auto',
};

/**
 * 可嵌入宿主的操作助手 Widget。
 * v2：扫描精简 a11y tree → 服务端单步决策 → 本地执行 → 再扫描（闭环）。
 * 使用 createElement 而非 JSX，避免被宿主 Vue JSX 插件误编译。
 */
export function AgentWidget(props: AgentWidgetProps): ReactElement {
  const {
    platformId,
    apiBaseUrl,
    sessionId,
    hostActions,
    routerPush,
    locale,
    maxActTurns = 8,
    defaultOpen = true,
  } = props;

  const resolvedSessionId = useMemo(
    () => sessionId ?? `session-${Math.random().toString(16).slice(2)}`,
    [sessionId],
  );

  const [open, setOpen] = useState(defaultOpen);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: newId(),
      role: 'bot',
      text: '你好。我会读取当前页控件（a11y），逐步帮你操作。试试：「帮我加入课程，班级码 123456」',
    },
  ]);
  const [pendingAct, setPendingAct] = useState<{
    act: AgentAct;
    confirmMessage?: string;
    goal: string;
    args: Record<string, unknown>;
    history: Array<{ act: AgentAct; ok: boolean }>;
    turn: number;
  } | null>(null);
  const [pendingExecute, setPendingExecute] = useState<
    Extract<RuntimeDecision, { type: 'execute' }> | null
  >(null);

  const executorRef = useRef<UiExecutor | null>(null);
  const loopAbortRef = useRef(false);
  const streamingBotIdRef = useRef<string | null>(null);

  function pushMessage(role: ChatMessage['role'], text: string) {
    const id = newId();
    setMessages((prev) => [...prev, { id, role, text }]);
    return id;
  }

  function updateMessage(id: string, text: string) {
    setMessages((prev) =>
      prev.map((m) => (m.id === id ? { ...m, text } : m)),
    );
  }

  function ensureExecutor() {
    if (!executorRef.current) {
      executorRef.current = new UiExecutor({ hostActions, routerPush });
    }
    return executorRef.current;
  }

  function resetExecutor() {
    executorRef.current?.destroy();
    executorRef.current = null;
  }

  async function runExecute(
    decision: Extract<RuntimeDecision, { type: 'execute' }>,
  ) {
    setBusy(true);
    const executor = ensureExecutor();
    try {
      pushMessage('system', `开始执行剧本：${decision.featureId}`);
      await executor.runSteps(decision.steps, decision.args);
      pushMessage('system', '执行完成');
    } catch (err) {
      pushMessage(
        'system',
        `执行失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      resetExecutor();
      setPendingExecute(null);
      setBusy(false);
    }
  }

  /**
   * Observe → Act → Observe 闭环。
   * fromTurn / seedHistory 用于确认后继续。
   */
  async function runActLoop(options: {
    goal: string;
    args?: Record<string, unknown>;
    turn?: number;
    history?: Array<{ act: AgentAct; ok: boolean }>;
    lastAct?: AgentAct;
    lastOk?: boolean;
    lastError?: string;
    /** 若已有待确认动作，确认后先执行再继续 */
    pendingFirstAct?: AgentAct;
    enrichCount?: number;
    regions?: PageRegion[];
    enrichFocus?: string[];
  }) {
    setBusy(true);
    loopAbortRef.current = false;
    const executor = ensureExecutor();
    executor.beginCursor();

    let args: Record<string, unknown> = { ...(options.args ?? {}) };
    let turn = options.turn ?? 0;
    let history = [...(options.history ?? [])];
    let lastAct = options.lastAct;
    let lastOk = options.lastOk;
    let lastError = options.lastError;
    let enrichCount = options.enrichCount ?? 0;
    let regions: PageRegion[] | undefined = options.regions;
    let enrichFocus: string[] | undefined = options.enrichFocus;

    try {
      if (options.pendingFirstAct) {
        const act = options.pendingFirstAct;
        setStatusText(statusBusy(act));
        try {
          await executor.runAct(act, args);
          history.push({ act, ok: true });
          lastAct = act;
          lastOk = true;
          lastError = undefined;
          turn += 1;
          setStatusText('继续…');
          await wait(280);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          history.push({ act, ok: false });
          lastAct = act;
          lastOk = false;
          lastError = msg;
          pushMessage('system', `这一步没做成：${msg}`);
          return;
        }
      }

      while (!loopAbortRef.current && turn < maxActTurns) {
        setStatusText(
          turn === 0 ? '正在扫描页面并连接助手…' : `正在规划第 ${turn + 1} 步…`,
        );
        let snapshot = scanA11yTree();
        // 已 enrich：持续带上 regions（每轮可重扫以跟上 DOM）
        if (enrichCount > 0) {
          const fresh = scanPageRegions({ focus: enrichFocus });
          regions = fresh.length ? fresh : regions;
          if (regions?.length) {
            snapshot = mergeRegionsIntoSnapshot(snapshot, regions);
          }
        }
        const botId = pushMessage('bot', '');
        streamingBotIdRef.current = botId;
        let gotText = false;
        const { decision, reply } = await postChat(
          apiBaseUrl,
          {
            platformId,
            sessionId: resolvedSessionId,
            message: options.goal,
            context: {
              currentRoute: snapshot.route,
              locale,
              snapshot,
              args,
              loop: {
                turn,
                lastAct,
                lastOk,
                lastError,
                history,
                enrichCount,
              },
            },
          },
          {
            onStatus: (status) => {
              if (status.message) setStatusText(status.message);
            },
            onTextDelta: (_delta, full) => {
              gotText = true;
              setStatusText('');
              updateMessage(botId, full);
            },
          },
        );
        streamingBotIdRef.current = null;
        setStatusText('');
        if (reply) updateMessage(botId, reply);
        else if (!gotText) updateMessage(botId, '…');

        if (decision.type === 'enrich') {
          enrichFocus = decision.focus;
          // 深扫是内部步骤：进度放状态栏，不刷系统消息
          if (reply?.trim()) {
            /* bot 话术已说明原因 */
          } else {
            updateMessage(botId, '页面信息有点不全，我先补充扫描再继续。');
          }
          setStatusText('正在补充扫描页面结构…');
          const fresh = scanPageRegions({ focus: decision.focus });
          regions = fresh;
          enrichCount += 1;
          setStatusText(
            fresh.length
              ? `已补充 ${fresh.length} 个区域，重新规划…`
              : '补充扫描完成，继续规划…',
          );
          await wait(120);
          continue;
        }

        if (decision.type === 'ask' || decision.type === 'answer') {
          return;
        }
        if (decision.type === 'refuse') {
          return;
        }
        if (decision.type === 'done') {
          if (!reply) updateMessage(botId, decision.summary || '完成');
          return;
        }
        if (decision.type === 'execute') {
          await executor.endCursor();
          if (decision.confirmRequired) {
            setPendingExecute(decision);
            return;
          }
          await executor.runSteps(decision.steps, decision.args);
          pushMessage('system', '剧本执行完成');
          return;
        }
        if (decision.type === 'act') {
          if (decision.args) {
            args = { ...args, ...decision.args };
          }

          // 对话区只保留助手说明；无 reply 时补一句人话，不写「尝试 N/M」
          if (!reply?.trim()) {
            updateMessage(botId, narrateStep(decision.act));
          }

          if (decision.confirmRequired) {
            setPendingAct({
              act: decision.act,
              confirmMessage: decision.confirmMessage,
              goal: options.goal,
              args,
              history,
              turn,
            });
            return;
          }

          setStatusText(statusBusy(decision.act));
          try {
            await executor.runAct(decision.act, args);
            history.push({ act: decision.act, ok: true });
            lastAct = decision.act;
            lastOk = true;
            lastError = undefined;
            turn += 1;
            setStatusText('继续…');
            await wait(280);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            history.push({ act: decision.act, ok: false });
            lastAct = decision.act;
            lastOk = false;
            lastError = msg;
            pushMessage('system', `这一步没做成：${msg}`);
            setStatusText('换个方式继续…');
            turn += 1;
          }
          continue;
        }

        if (!reply) updateMessage(botId, '收到未知决策');
        return;
      }

      if (turn >= maxActTurns) {
        pushMessage('system', '已达最大操作步数，停止本轮');
      }
    } catch (err) {
      setStatusText('');
      streamingBotIdRef.current = null;
      pushMessage(
        'bot',
        `请求失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setStatusText('');
      await executor.endCursor();
      resetExecutor();
      setBusy(false);
    }
  }

  async function handleSend(event?: FormEvent) {
    event?.preventDefault();
    const message = input.trim();
    if (!message || busy) return;

    setInput('');
    pushMessage('user', message);
    setPendingAct(null);
    setPendingExecute(null);
    await runActLoop({ goal: message });
  }

  if (!open) {
    return createElement(
      'button',
      {
        type: 'button',
        className: 'agent-widget__fab',
        onClick: () => setOpen(true),
        'aria-label': '打开操作助手',
        style: fabStyle,
      },
      '助手',
    );
  }

  return createElement(
    'div',
    {
      className: 'agent-widget',
      role: 'dialog',
      'aria-label': '操作助手',
      style: panelStyle,
    },
    createElement(
      'div',
      { className: 'agent-widget__header' },
      createElement('strong', null, '操作助手'),
      createElement(
        'button',
        {
          type: 'button',
          onClick: () => setOpen(false),
          'aria-label': '收起',
        },
        '×',
      ),
    ),
    createElement(
      'div',
      { className: 'agent-widget__messages' },
      messages.map((msg) =>
        createElement(
          'div',
          {
            key: msg.id,
            className: `agent-widget__msg agent-widget__msg--${msg.role}${
              msg.role === 'bot' &&
              !msg.text &&
              streamingBotIdRef.current === msg.id
                ? ' agent-widget__msg--typing'
                : ''
            }`,
          },
          msg.text
            ? msg.text
            : msg.role === 'bot'
              ? createElement(
                  'span',
                  { className: 'agent-widget__typing', 'aria-label': '正在输入' },
                  createElement('i'),
                  createElement('i'),
                  createElement('i'),
                )
              : '',
        ),
      ),
      statusText
        ? createElement(
            'div',
            {
              key: 'status',
              className: 'agent-widget__status',
              role: 'status',
              'aria-live': 'polite',
            },
            createElement('span', { className: 'agent-widget__status-dot' }),
            statusText,
          )
        : null,
    ),
    pendingAct
      ? createElement(
          'div',
          { className: 'agent-widget__confirm' },
          createElement(
            'div',
            null,
            pendingAct.confirmMessage ??
              `即将执行「${pendingAct.act.description ?? pendingAct.act.action}」，是否继续？`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-actions' },
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  const pending = pendingAct;
                  setPendingAct(null);
                  void runActLoop({
                    goal: pending.goal,
                    args: pending.args,
                    turn: pending.turn,
                    history: pending.history,
                    pendingFirstAct: pending.act,
                  });
                },
              },
              '确认执行',
            ),
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  setPendingAct(null);
                  pushMessage('system', '已取消执行');
                },
              },
              '取消',
            ),
          ),
        )
      : null,
    pendingExecute
      ? createElement(
          'div',
          { className: 'agent-widget__confirm' },
          createElement(
            'div',
            null,
            pendingExecute.confirmMessage ??
              `即将执行「${pendingExecute.featureId}」，是否继续？`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-actions' },
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => void runExecute(pendingExecute),
              },
              '确认执行',
            ),
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  setPendingExecute(null);
                  pushMessage('system', '已取消执行');
                },
              },
              '取消',
            ),
          ),
        )
      : null,
    createElement(
      'form',
      {
        className: 'agent-widget__form',
        onSubmit: (e: FormEvent) => void handleSend(e),
      },
      createElement('input', {
        value: input,
        disabled: busy,
        placeholder: '描述你想做的操作…',
        onChange: (e: { target: { value: string } }) =>
          setInput(e.target.value),
      }),
      createElement(
        'button',
        {
          type: 'submit',
          disabled: busy || !input.trim(),
        },
        '发送',
      ),
    ),
  );
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function actionVerb(action: AgentAct['action']): string {
  const map: Record<AgentAct['action'], string> = {
    hover: '查看',
    click: '点击',
    fill: '填写',
    waitFor: '等待',
    navigate: '跳转',
    hostInvoke: '执行',
  };
  return map[action] || action;
}

/** 无模型 reply 时的兜底人话（不带步骤编号） */
function narrateStep(act: AgentAct): string {
  if (act.description?.trim()) return act.description.trim();
  if (act.action === 'fill' && act.text) {
    return `正在把内容改成「${act.text}」。`;
  }
  if (act.action === 'navigate' && act.route) {
    return `正在前往 ${act.route}。`;
  }
  if (act.hostAction) {
    return `正在执行「${act.hostAction}」。`;
  }
  return `正在${actionVerb(act.action)}页面上的相关控件。`;
}

function statusBusy(act: AgentAct): string {
  if (act.action === 'fill') return '正在填写…';
  if (act.action === 'hover') return '正在查看页面…';
  if (act.action === 'click') return '正在点击…';
  if (act.action === 'waitFor') return '等待页面更新…';
  if (act.action === 'navigate') return '正在跳转…';
  return '处理中…';
}
