import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Alert,
  Button,
  Empty,
  Modal,
  Select,
  Space,
  Spin,
  Typography,
  message as antMessage,
} from 'antd';
import {
  ClearOutlined,
  ClusterOutlined,
  MergeCellsOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import type { KnowledgeGraphDraft } from '@pantomime/agent-protocol';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  consolidateKnowledgeDraft,
  getKnowledgeDraft,
  mergeKnowledgeNodes,
  sanitizeKnowledgeDraft,
} from '../knowledgeApi';
import { systemPath } from '../navigation';

function confirmAction(options: {
  title: string;
  content: ReactNode;
  okText?: string;
  okType?: 'primary' | 'danger';
}): Promise<boolean> {
  return new Promise((resolve) => {
    Modal.confirm({
      title: options.title,
      content: options.content,
      okText: options.okText ?? '确认',
      cancelText: '取消',
      okButtonProps: {
        danger: options.okType === 'danger',
      },
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

export function AdvancedPage({ system }: { system: ConnectedSystem }) {
  const [draft, setDraft] = useState<KnowledgeGraphDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mergeFromId, setMergeFromId] = useState<string | null>(null);
  const [mergeAbsorbId, setMergeAbsorbId] = useState<string | undefined>();
  const [mergeKeepId, setMergeKeepId] = useState<string | undefined>();

  const refresh = useCallback(async () => {
    const g = await getKnowledgeDraft(system.id);
    setDraft(g);
  }, [system.id]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        setError(null);
        await refresh();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  async function onConsolidate() {
    const ok = await confirmAction({
      title: '确认整理近重复？',
      content: '将合并标题相近的功能节点并重映射关系；有摘要冲突的会标为 P0。',
      okText: '开始整理',
    });
    if (!ok) return;

    setBusy(true);
    setError(null);
    try {
      const before = draft?.graph.nodes.length ?? 0;
      const next = await consolidateKnowledgeDraft(system.id);
      setDraft(next);
      const after = next.graph.nodes.length;
      antMessage.success(
        before === after
          ? `近重复整理完成（仍为 ${after} 个功能；冲突已标 P0）`
          : `近重复整理：功能 ${before} → ${after}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSanitize() {
    const ok = await confirmAction({
      title: '确认清理失效来源？',
      content:
        '将去掉已删除文档留下的脏引用；无合法来源的功能/关系会被移除。已发布包不受影响。',
      okText: '清理',
      okType: 'danger',
    });
    if (!ok) return;

    setBusy(true);
    setError(null);
    try {
      const before = draft?.graph.nodes.length ?? 0;
      const next = await sanitizeKnowledgeDraft(system.id);
      setDraft(next);
      const after = next?.graph.nodes.length ?? 0;
      antMessage.success(
        `已清理失效来源：功能 ${before} → ${after}（仅保留仍存在文档贡献的项）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onConfirmMerge() {
    const absorbId =
      mergeFromId === '__pick__' ? mergeAbsorbId : (mergeFromId ?? undefined);
    if (!absorbId || !mergeKeepId || absorbId === mergeKeepId) return;
    setBusy(true);
    setError(null);
    try {
      const next = await mergeKnowledgeNodes(system.id, mergeKeepId, [
        absorbId,
      ]);
      setDraft(next);
      const keepTitle =
        next.graph.nodes.find((n) => n.id === mergeKeepId)?.title ?? '目标节点';
      antMessage.success(`已合并到「${keepTitle}」，关系已重映射`);
      setMergeFromId(null);
      setMergeAbsorbId(undefined);
      setMergeKeepId(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function closeMergeModal() {
    setMergeFromId(null);
    setMergeAbsorbId(undefined);
    setMergeKeepId(undefined);
  }

  const mergePickMode = mergeFromId === '__pick__';
  const effectiveAbsorbId = mergePickMode
    ? mergeAbsorbId
    : (mergeFromId ?? undefined);
  const mergeFromNode = draft?.graph.nodes.find(
    (n) => n.id === effectiveAbsorbId,
  );
  const mergeNodeOptions =
    draft?.graph.nodes
      .filter((n) => n.reviewStatus !== 'rejected')
      .map((n) => ({
        value: n.id,
        label: `${n.title}（${n.priority}/${n.reviewStatus === 'pending' ? '待审' : n.reviewStatus === 'accepted' ? '已接受' : n.reviewStatus}）`,
      })) ?? [];
  const mergeTargetOptions = mergeNodeOptions.filter(
    (o) => o.value !== effectiveAbsorbId,
  );

  return (
    <div className="page-scroll w-full">
      <div className="flex flex-wrap items-start justify-between gap-10px mb-14px">
        <div className="min-w-0">
          <Typography.Title level={3} className="mb-4px!">
            高级工具
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mb-0! text-13px">
            合并节点、清理失效来源与近重复整理属于运维操作，不在文档审阅主路径上；误操作可能影响草稿，请确认后再执行。
          </Typography.Paragraph>
        </div>
        <Button
          icon={<ReloadOutlined />}
          loading={loading}
          disabled={busy}
          onClick={() => {
            setLoading(true);
            void refresh()
              .catch((err) =>
                setError(err instanceof Error ? err.message : String(err)),
              )
              .finally(() => setLoading(false));
          }}
        >
          刷新草稿
        </Button>
      </div>

      {error ? (
        <Alert
          type="error"
          showIcon
          className="mb-12px"
          message={error}
          closable
          onClose={() => setError(null)}
        />
      ) : null}

      {loading ? (
        <div className="py-40px flex justify-center">
          <Spin tip="加载草稿…" />
        </div>
      ) : !draft ? (
        <Empty description="暂无知识草稿">
          <Typography.Paragraph type="secondary" className="mb-12px!">
            请先在文档页上传并抽取，生成草稿后再使用高级工具。
          </Typography.Paragraph>
          <Link to={systemPath(system.id, 'requirements')}>前往文档</Link>
        </Empty>
      ) : (
        <div className="p-16px rounded-8px border border-line bg-#fafbfc w-full max-w-640px">
          <Typography.Text type="secondary" className="block mb-12px text-13px">
            当前草稿：{draft.graph.nodes.length} 个功能节点
          </Typography.Text>
          <Space wrap size={8}>
            <Button
              disabled={busy}
              icon={<MergeCellsOutlined />}
              onClick={() => {
                setMergeFromId('__pick__');
                setMergeAbsorbId(undefined);
                setMergeKeepId(undefined);
              }}
            >
              合并节点
            </Button>
            <Button
              disabled={busy}
              icon={<ClearOutlined />}
              onClick={() => void onSanitize()}
            >
              清理失效来源
            </Button>
            <Button
              disabled={busy}
              icon={<ClusterOutlined />}
              onClick={() => void onConsolidate()}
            >
              整理近重复
            </Button>
          </Space>
        </div>
      )}

      <Modal
        title="合并功能节点"
        open={Boolean(mergeFromId)}
        okText="确认合并"
        cancelText="取消"
        confirmLoading={busy}
        okButtonProps={{
          disabled:
            !mergeKeepId ||
            !effectiveAbsorbId ||
            effectiveAbsorbId === mergeKeepId,
        }}
        onOk={() => void onConfirmMerge()}
        onCancel={closeMergeModal}
      >
        <Typography.Paragraph>
          {mergePickMode ? (
            <>
              选择要并入的节点与保留节点：保留项文案不变，被并入项的来源/证据会挂过去，关系边会改挂到保留项。
            </>
          ) : (
            <>
              将「
              <Typography.Text strong>{mergeFromNode?.title}</Typography.Text>
              」并入下面保留的节点：保留项文案不变，被并入项的来源/证据会挂过去，关系边会改挂到保留项。
            </>
          )}
        </Typography.Paragraph>
        <Typography.Text type="secondary" className="mb-8px block">
          例如：把实现隐喻名（壳层/导航容器等）并入对应的用户可感知功能名。
        </Typography.Text>
        {mergePickMode ? (
          <Select
            className="w-full mb-12px"
            showSearch
            optionFilterProp="label"
            placeholder="选择要并入（丢弃其标题）的节点"
            value={mergeAbsorbId}
            options={mergeNodeOptions.filter((o) => o.value !== mergeKeepId)}
            onChange={(v) => {
              setMergeAbsorbId(v);
              if (v === mergeKeepId) setMergeKeepId(undefined);
            }}
          />
        ) : null}
        <Select
          className="w-full"
          showSearch
          optionFilterProp="label"
          placeholder="选择要保留的准确名称"
          value={mergeKeepId}
          options={mergeTargetOptions}
          onChange={(v) => setMergeKeepId(v)}
        />
      </Modal>
    </div>
  );
}
