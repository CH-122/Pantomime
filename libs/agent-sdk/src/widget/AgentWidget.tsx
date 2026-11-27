import { useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  AgentEmbedOptions,
  RuntimeDecision,
} from '@athena/agent-protocol';
import { postChat } from '../chat/client';
import { UiExecutor } from '../executor/uiExecutor';
import './styles.css';

interface ChatMessage {
  id: string;
  role: 'user' | 'bot' | 'system';
  text: string;
}

interface AgentWidgetProps extends AgentEmbedOptions {
  /** 挂载后默认展开 */
  defaultOpen?: boolean;
}

function newId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** 可嵌入宿主的操作助手 Widget */
export function AgentWidget(props: AgentWidgetProps) {
  const {
    platformId,
    apiBaseUrl,
    sessionId,
    hostActions,
    routerPush,
    locale,
    defaultOpen = true,
  } = props;

  const resolvedSessionId = useMemo(
    () => sessionId ?? `session-${Math.random().toString(16).slice(2)}`,
    [sessionId],
  );

  const [open, setOpen] = useState(defaultOpen);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: newId(),
      role: 'bot',
      text: '你好，我可以按已发布剧本帮你操作页面。试试：「帮我加入课程，班级码 123456」',
    },
  ]);
  const [pendingExecute, setPendingExecute] = useState<
    Extract<RuntimeDecision, { type: 'execute' }> | null
  >(null);

  const executorRef = useRef<UiExecutor | null>(null);

  function pushMessage(role: ChatMessage['role'], text: string) {
    setMessages((prev) => [...prev, { id: newId(), role, text }]);
  }

  function ensureExecutor() {
    if (!executorRef.current) {
      executorRef.current = new UiExecutor({ hostActions, routerPush });
    }
    return executorRef.current;
  }

  async function runExecute(
    decision: Extract<RuntimeDecision, { type: 'execute' }>,
  ) {
    setBusy(true);
    try {
      const executor = ensureExecutor();
      pushMessage('system', `开始执行：${decision.featureId}`);
      await executor.runSteps(decision.steps, decision.args);
      pushMessage('system', '执行完成');
    } catch (err) {
      pushMessage(
        'system',
        `执行失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setPendingExecute(null);
      setBusy(false);
    }
  }

  async function handleSend(event?: FormEvent) {
    event?.preventDefault();
    const message = input.trim();
    if (!message || busy) return;

    setInput('');
    pushMessage('user', message);
    setBusy(true);
    setPendingExecute(null);

    try {
      const { decision, reply } = await postChat(apiBaseUrl, {
        platformId,
        sessionId: resolvedSessionId,
        message,
        context: {
          currentRoute: window.location.pathname,
          locale,
        },
      });

      pushMessage('bot', reply);

      if (decision.type === 'execute') {
        if (decision.confirmRequired) {
          setPendingExecute(decision);
          setBusy(false);
        } else {
          // runExecute 内部会管理 busy
          setBusy(false);
          await runExecute(decision);
        }
        return;
      }
    } catch (err) {
      pushMessage(
        'bot',
        `请求失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="agent-widget__fab"
        onClick={() => setOpen(true)}
        aria-label="打开操作助手"
      >
        助手
      </button>
    );
  }

  return (
    <div className="agent-widget" role="dialog" aria-label="操作助手">
      <div className="agent-widget__header">
        <strong>操作助手</strong>
        <button type="button" onClick={() => setOpen(false)} aria-label="收起">
          ×
        </button>
      </div>

      <div className="agent-widget__messages">
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`agent-widget__msg agent-widget__msg--${msg.role}`}
          >
            {msg.text}
          </div>
        ))}
      </div>

      {pendingExecute ? (
        <div className="agent-widget__confirm">
          <div>
            {pendingExecute.confirmMessage ??
              `即将执行「${pendingExecute.featureId}」，是否继续？`}
          </div>
          <div className="agent-widget__confirm-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => void runExecute(pendingExecute)}
            >
              确认执行
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setPendingExecute(null);
                pushMessage('system', '已取消执行');
              }}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      <form className="agent-widget__form" onSubmit={(e) => void handleSend(e)}>
        <input
          value={input}
          disabled={busy}
          placeholder="描述你想做的操作…"
          onChange={(e) => setInput(e.target.value)}
        />
        <button type="submit" disabled={busy || !input.trim()}>
          发送
        </button>
      </form>
    </div>
  );
}
