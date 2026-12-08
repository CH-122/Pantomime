import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  Alert,
  Button,
  Collapse,
  Drawer,
  Empty,
  Input,
  Popconfirm,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
  message as antMessage,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { DeleteOutlined, ReloadOutlined } from '@ant-design/icons';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  clearRuntimeTraces,
  getRuntimeTrace,
  listRuntimeTraces,
  type RuntimeTraceEvent,
  type RuntimeTraceStepDetail,
  type RuntimeTraceTurnDetail,
  type RuntimeTraceTurnListItem,
} from '../runtimeTraceApi';

const KIND_COLOR: Record<string, string> = {
  phase: 'default',
  intent: 'blue',
  basis: 'purple',
  snapshot: 'cyan',
  llm_call: 'orange',
  decision: 'green',
  error: 'red',
  status: 'geekblue',
};

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function JsonBlock({ value }: { value: unknown }) {
  const text = useMemo(() => {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }, [value]);

  return (
    <pre
      className="m-0 p-12px rounded-6px overflow-auto max-h-420px text-12px leading-18px"
      style={{
        background: 'var(--ant-color-fill-quaternary, #f5f5f5)',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      }}
    >
      {text}
    </pre>
  );
}

function EventPanel({ event }: { event: RuntimeTraceEvent }) {
  const payload = event.payload ?? {};
  const items: Array<{ key: string; label: string; children: ReactNode }> = [];

  if (event.kind === 'llm_call') {
    if (payload.messages) {
      items.push({
        key: 'messages',
        label: 'Messages（完整 prompt）',
        children: <JsonBlock value={payload.messages} />,
      });
    }
    if (payload.system || payload.prompt) {
      items.push({
        key: 'prompt',
        label: 'System / Prompt',
        children: (
          <JsonBlock
            value={{ system: payload.system, prompt: payload.prompt }}
          />
        ),
      });
    }
    if (payload.response) {
      items.push({
        key: 'response',
        label: '模型回复',
        children: <JsonBlock value={payload.response} />,
      });
    }
    items.push({
      key: 'meta',
      label: '调用元数据',
      children: (
        <JsonBlock
          value={{
            purpose: payload.purpose,
            model: payload.model,
            usage: payload.usage,
            temperature: payload.temperature,
            json: payload.json,
            durationMs: payload.durationMs,
            error: payload.error,
          }}
        />
      ),
    });
  } else if (event.kind === 'snapshot') {
    items.push({
      key: 'summary',
      label: '快照摘要',
      children: (
        <JsonBlock
          value={{
            route: payload.route,
            title: payload.title,
            fingerprint: payload.fingerprint,
            treeNodeCount: payload.treeNodeCount,
            regionCount: payload.regionCount,
            truncated: payload.truncated,
            currentRoute: payload.currentRoute,
            loop: payload.loop,
            args: payload.args,
          }}
        />
      ),
    });
    if (payload.tree) {
      items.push({
        key: 'tree',
        label: 'a11y tree',
        children: <JsonBlock value={payload.tree} />,
      });
    }
    if (payload.regions) {
      items.push({
        key: 'regions',
        label: 'regions',
        children: <JsonBlock value={payload.regions} />,
      });
    }
    if (payload.textOutline) {
      items.push({
        key: 'outline',
        label: 'textOutline',
        children: <JsonBlock value={payload.textOutline} />,
      });
    }
  } else if (event.kind === 'basis') {
    items.push({
      key: 'basis',
      label: '决策依据（完整）',
      children: <JsonBlock value={payload} />,
    });
  } else {
    items.push({
      key: 'payload',
      label: '载荷',
      children: <JsonBlock value={payload} />,
    });
  }

  return (
    <div className="mb-16px">
      <div className="flex items-center gap-8px mb-8px flex-wrap">
        <Tag color={KIND_COLOR[event.kind] ?? 'default'}>{event.kind}</Tag>
        <Typography.Text type="secondary" className="text-12px">
          #{event.seq} · {formatTime(event.createdAt)}
        </Typography.Text>
        <Typography.Text className="text-13px">{event.summary}</Typography.Text>
      </div>
      <Collapse
        size="small"
        items={items.map((it) => ({
          key: it.key,
          label: it.label,
          children: it.children,
        }))}
      />
    </div>
  );
}

export function TracePage({ system }: { system: ConnectedSystem }) {
  const [items, setItems] = useState<RuntimeTraceTurnListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = 30;

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<RuntimeTraceTurnDetail | null>(null);
  const [clearing, setClearing] = useState(false);

  const sessionFilter = sessionId.trim();

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listRuntimeTraces(system.id, {
        sessionId: sessionId.trim() || undefined,
        limit,
        offset,
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [system.id, sessionId, offset]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleClear() {
    setClearing(true);
    try {
      const res = await clearRuntimeTraces(system.id, {
        sessionId: sessionFilter || undefined,
      });
      antMessage.success(
        sessionFilter
          ? `已清空会话 ${sessionFilter}：${res.deletedTurns} 条回合`
          : `已清空本平台运行日志：${res.deletedTurns} 条回合`,
      );
      setDetailOpen(false);
      setDetail(null);
      if (offset !== 0) {
        setOffset(0);
      } else {
        await refresh();
      }
    } catch (err) {
      antMessage.error(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  }

  async function openDetail(turnId: string) {
    setDetailOpen(true);
    setDetailLoading(true);
    setDetail(null);
    try {
      const row = await getRuntimeTrace(system.id, turnId);
      setDetail(row);
    } catch (err) {
      antMessage.error(err instanceof Error ? err.message : String(err));
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  }

  const columns: ColumnsType<RuntimeTraceTurnListItem> = [
    {
      title: '时间',
      dataIndex: 'startedAt',
      width: 168,
      render: (v: string) => formatTime(v),
    },
    {
      title: '通道',
      dataIndex: 'channel',
      width: 72,
      render: (v: string) => <Tag>{v}</Tag>,
    },
    {
      title: '用户问题',
      dataIndex: 'message',
      ellipsis: true,
      render: (v: string) => v || '（空）',
    },
    {
      title: '意图',
      dataIndex: 'intent',
      width: 100,
      render: (v: string | null) => v ?? '—',
    },
    {
      title: '决策',
      dataIndex: 'decisionType',
      width: 88,
      render: (v: string | null) => (v ? <Tag color="green">{v}</Tag> : '—'),
    },
    {
      title: '步数',
      dataIndex: 'stepCount',
      width: 64,
      render: (v: number | undefined) => v ?? 1,
    },
    {
      title: '引擎',
      dataIndex: 'engine',
      width: 140,
      ellipsis: true,
      render: (v: string | null) => v ?? '—',
    },
    {
      title: '耗时',
      dataIndex: 'durationMs',
      width: 80,
      render: (v: number | null) => (v != null ? `${v}ms` : '—'),
    },
    {
      title: '',
      key: 'action',
      width: 72,
      render: (_, row) => (
        <Button
          type="link"
          size="small"
          onClick={() => void openDetail(row.id)}
        >
          详情
        </Button>
      ),
    },
  ];

  return (
    <div className="w-full">
      <div className="flex items-start justify-between gap-16px mb-16px flex-wrap">
        <div>
          <Typography.Title level={3} className="m-0!">
            运行日志
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="m-0! mt-4px!">
            同一任务目标聚合成一行；详情可下钻每步决策、模型调用与快照。
          </Typography.Paragraph>
        </div>
        <Space wrap>
          <Input
            allowClear
            placeholder="按 sessionId 筛选"
            value={sessionId}
            onChange={(e) => {
              setOffset(0);
              setSessionId(e.target.value);
            }}
            className="w-220px"
          />
          <Button
            icon={<ReloadOutlined />}
            onClick={() => void refresh()}
            loading={loading}
          >
            刷新
          </Button>
          <Popconfirm
            title={
              sessionFilter
                ? `清空会话「${sessionFilter}」的运行日志？`
                : '清空本平台全部运行日志？'
            }
            description="删除后不可恢复。"
            okText="清空"
            cancelText="取消"
            okButtonProps={{ danger: true, loading: clearing }}
            onConfirm={() => void handleClear()}
          >
            <Button
              danger
              icon={<DeleteOutlined />}
              loading={clearing}
              disabled={total === 0 && !loading}
            >
              {sessionFilter ? '清空该会话' : '清空日志'}
            </Button>
          </Popconfirm>
        </Space>
      </div>

      {error ? (
        <Alert
          type="error"
          showIcon
          className="mb-16px"
          message="加载失败"
          description={
            <>
              <div>{error}</div>
              <div className="mt-8px text-12px">
                若提示表/列不存在，请在 Postgres 执行{' '}
                <code>db/init/008_runtime_chat_trace.sql</code> 与{' '}
                <code>db/init/009_runtime_chat_task_id.sql</code>
                ，或临时开启 <code>TYPEORM_SYNC=true</code> 后重启 server。
              </div>
            </>
          }
        />
      ) : null}

      <Spin spinning={loading}>
        {items.length === 0 && !loading ? (
          <Empty description="暂无运行日志。发起一次 Chat 后会出现在这里。" />
        ) : (
          <Table
            rowKey="id"
            size="middle"
            columns={columns}
            dataSource={items}
            pagination={{
              current: Math.floor(offset / limit) + 1,
              pageSize: limit,
              total,
              showSizeChanger: false,
              onChange: (page) => setOffset((page - 1) * limit),
            }}
            onRow={(row) => ({
              onClick: () => void openDetail(row.id),
              className: 'cursor-pointer',
            })}
          />
        )}
      </Spin>

      <Drawer
        title="任务轨迹详情"
        width={800}
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        destroyOnClose
      >
        {detailLoading ? (
          <div className="py-48px text-center">
            <Spin />
          </div>
        ) : detail ? (
          <TaskDetailBody detail={detail} />
        ) : null}
      </Drawer>
    </div>
  );
}

function TaskDetailBody({ detail }: { detail: RuntimeTraceTurnDetail }) {
  const steps: RuntimeTraceStepDetail[] =
    detail.steps?.length > 0
      ? detail.steps
      : detail.events
        ? [
            {
              ...detail,
              events: detail.events,
            },
          ]
        : [];

  return (
    <div>
      <Typography.Title level={5} className="mt-0!">
        用户问题
      </Typography.Title>
      <Typography.Paragraph className="whitespace-pre-wrap">
        {detail.message || '（空）'}
      </Typography.Paragraph>

      <Space wrap className="mb-16px">
        <Tag>{detail.channel}</Tag>
        {detail.intent ? <Tag color="blue">{detail.intent}</Tag> : null}
        {detail.decisionType ? (
          <Tag color="green">{detail.decisionType}</Tag>
        ) : null}
        {detail.engine ? <Tag>{detail.engine}</Tag> : null}
        <Tag>{detail.stepCount ?? steps.length} 步</Tag>
        {detail.durationMs != null ? <Tag>{detail.durationMs}ms</Tag> : null}
        {detail.error ? <Tag color="red">error</Tag> : null}
      </Space>

      <Typography.Text type="secondary" className="block mb-8px text-12px">
        session: {detail.sessionId}
        {detail.taskId ? (
          <>
            <br />
            task: {detail.taskId}
          </>
        ) : null}
        <br />
        {formatTime(detail.startedAt)}
        {detail.finishedAt
          ? ` → ${formatTime(detail.finishedAt)}`
          : '（未结束）'}
      </Typography.Text>

      {detail.error ? (
        <Alert
          type="error"
          showIcon
          className="mb-16px"
          message={detail.error}
        />
      ) : null}

      {detail.reply ? (
        <>
          <Typography.Title level={5}>最终回复</Typography.Title>
          <Typography.Paragraph className="whitespace-pre-wrap">
            {detail.reply}
          </Typography.Paragraph>
        </>
      ) : null}

      <Typography.Title level={5}>分步时间线</Typography.Title>
      {steps.length === 0 ? (
        <Empty description="无步骤" />
      ) : (
        steps.map((step, index) => (
          <div
            key={step.id}
            className="mb-20px pb-16px"
            style={{
              borderBottom:
                index < steps.length - 1
                  ? '1px solid var(--ant-color-border-secondary, #f0f0f0)'
                  : undefined,
            }}
          >
            <div className="flex items-center gap-8px mb-8px flex-wrap">
              <Typography.Text strong>第 {index + 1} 步</Typography.Text>
              {step.decisionType ? (
                <Tag color="green">{step.decisionType}</Tag>
              ) : null}
              {step.durationMs != null ? <Tag>{step.durationMs}ms</Tag> : null}
              <Typography.Text type="secondary" className="text-12px">
                {formatTime(step.startedAt)}
              </Typography.Text>
            </div>
            {step.reply ? (
              <Typography.Paragraph
                type="secondary"
                className="text-13px whitespace-pre-wrap"
              >
                {step.reply}
              </Typography.Paragraph>
            ) : null}
            {step.events.length === 0 ? (
              <Empty
                description="无事件"
                image={Empty.PRESENTED_IMAGE_SIMPLE}
              />
            ) : (
              step.events.map((ev) => <EventPanel key={ev.id} event={ev} />)
            )}
          </div>
        ))
      )}
    </div>
  );
}
