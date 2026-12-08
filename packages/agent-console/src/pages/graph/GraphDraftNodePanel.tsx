import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Button,
  Input,
  Modal,
  Select,
  Space,
  Tag,
  Typography,
  message as antMessage,
} from 'antd';
import {
  CheckOutlined,
  CloseOutlined,
  DeleteOutlined,
  LinkOutlined,
  PlusOutlined,
  RollbackOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import type {
  KnowledgeDocumentMeta,
  KnowledgeFeatureEdgeRel,
  KnowledgeGraphDraft,
  KnowledgeGraphFeatureNode,
  KnowledgeNodeKind,
  KnowledgeReviewStatus,
} from '@pantomime/agent-protocol';
import {
  createKnowledgeDraftEdge,
  createKnowledgeDraftNode,
  deleteKnowledgeDraftNode,
  patchKnowledgeDraftNode,
  reviewKnowledgeItems,
} from '../../knowledgeApi';
import { documentPreviewPath } from '../../navigation';
import { reviewLabel } from './graph-view-model';

const KIND_LABEL: Record<KnowledgeNodeKind, string> = {
  module: '模块',
  page: '页面',
  feature: '功能',
};

const REL_OPTIONS: Array<{ value: KnowledgeFeatureEdgeRel; label: string }> = [
  { value: 'contains', label: '包含' },
  { value: 'depends_on', label: '依赖' },
  { value: 'prerequisite', label: '前置' },
  { value: 'related', label: '相关' },
];

function childKindsFor(parent: KnowledgeNodeKind): KnowledgeNodeKind[] {
  if (parent === 'module') return ['page'];
  if (parent === 'page') return ['feature'];
  return [];
}

function parentPath(nodeId: string, draft: KnowledgeGraphDraft): string {
  const byId = new Map(draft.graph.nodes.map((n) => [n.id, n]));
  const parentOf = new Map<string, string>();
  for (const e of draft.graph.edges) {
    if (e.rel === 'contains' && e.reviewStatus !== 'rejected') {
      parentOf.set(e.to, e.from);
    }
  }
  const parts: string[] = [];
  let cur: string | undefined = nodeId;
  const guard = new Set<string>();
  while (cur && !guard.has(cur)) {
    guard.add(cur);
    const n = byId.get(cur);
    if (n) parts.unshift(n.title);
    cur = parentOf.get(cur);
  }
  return parts.join(' / ');
}

interface GraphDraftNodePanelProps {
  platformId: string;
  draft: KnowledgeGraphDraft;
  node: KnowledgeGraphFeatureNode;
  docs: KnowledgeDocumentMeta[];
  busy: boolean;
  onBusy: (v: boolean) => void;
  onDraft: (draft: KnowledgeGraphDraft) => void;
}

export function GraphDraftNodePanel({
  platformId,
  draft,
  node,
  docs,
  busy,
  onBusy,
  onDraft,
}: GraphDraftNodePanelProps) {
  const navigate = useNavigate();
  const [title, setTitle] = useState(node.title);
  const [summary, setSummary] = useState(node.summary ?? '');
  const [hintedPath, setHintedPath] = useState(
    node.routes?.[0]?.hintedPath ?? '',
  );
  const [parentId, setParentId] = useState<string | undefined>(() => {
    const e = draft.graph.edges.find(
      (x) => x.rel === 'contains' && x.to === node.id,
    );
    return e?.from;
  });

  useEffect(() => {
    setTitle(node.title);
    setSummary(node.summary ?? '');
    setHintedPath(node.routes?.[0]?.hintedPath ?? '');
    const e = draft.graph.edges.find(
      (x) => x.rel === 'contains' && x.to === node.id,
    );
    setParentId(e?.from);
  }, [node.id, node.title, node.summary, node.routes, draft.graph.edges]);

  const docName = (id: string) =>
    docs.find((d) => d.id === id)?.filename ?? id.slice(0, 8);

  const quotes = (node.evidence ?? [])
    .map((e) => e.quote?.trim())
    .filter(Boolean) as string[];

  const parentOptions = useMemo(() => {
    return draft.graph.nodes
      .filter((n) => {
        if (n.id === node.id) return false;
        if (node.kind === 'page') return n.kind === 'module';
        if (node.kind === 'feature') return n.kind === 'page';
        return false;
      })
      .map((n) => ({
        value: n.id,
        label: `${KIND_LABEL[n.kind]} · ${n.title}`,
      }));
  }, [draft.graph.nodes, node.id, node.kind]);

  const path = parentPath(node.id, draft);
  const canAddChild = childKindsFor(node.kind).length > 0;

  async function run(mut: () => Promise<KnowledgeGraphDraft>) {
    onBusy(true);
    try {
      const next = await mut();
      onDraft(next);
    } catch (err) {
      antMessage.error(err instanceof Error ? err.message : String(err));
    } finally {
      onBusy(false);
    }
  }

  function setReview(reviewStatus: KnowledgeReviewStatus) {
    void run(() =>
      reviewKnowledgeItems(platformId, [
        { kind: 'node', id: node.id, reviewStatus },
      ]),
    );
  }

  function openSourceDoc(documentId: string) {
    navigate(documentPreviewPath(platformId, documentId));
  }

  const primarySourceId = node.sourceDocumentIds?.[0];

  function onSaveFields() {
    void run(() =>
      patchKnowledgeDraftNode(platformId, node.id, {
        title: title.trim(),
        summary: summary.trim() || null,
        hintedPath:
          node.kind === 'page' ? hintedPath.trim() || null : undefined,
        parentId: node.kind === 'module' ? undefined : (parentId ?? null),
      }),
    );
  }

  function onDelete() {
    Modal.confirm({
      title: `删除节点「${node.title}」？`,
      content: '将从草稿移除该节点及其相关边，不可恢复（需重新抽取才会回来）。',
      okType: 'danger',
      onOk: () =>
        run(() => deleteKnowledgeDraftNode(platformId, node.id)).then(() => {
          antMessage.success('已删除');
        }),
    });
  }

  function openAddChild() {
    const kinds = childKindsFor(node.kind);
    if (kinds.length === 0) return;
    let kind = kinds[0];
    let childTitle = '';
    let childSummary = '';
    Modal.confirm({
      title: '新增子节点',
      content: (
        <Space direction="vertical" className="w-full mt-12px">
          <Select
            className="w-full"
            defaultValue={kind}
            options={kinds.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            onChange={(v) => {
              kind = v;
            }}
          />
          <Input
            placeholder="标题"
            onChange={(e) => {
              childTitle = e.target.value;
            }}
          />
          <Input.TextArea
            placeholder="摘要（可选）"
            rows={3}
            onChange={(e) => {
              childSummary = e.target.value;
            }}
          />
        </Space>
      ),
      onOk: async () => {
        if (!childTitle.trim()) {
          antMessage.warning('请填写标题');
          throw new Error('title');
        }
        await run(() =>
          createKnowledgeDraftNode(platformId, {
            kind,
            title: childTitle.trim(),
            summary: childSummary.trim() || undefined,
            parentId: node.id,
          }),
        );
        antMessage.success('已新增子节点');
      },
    });
  }

  function openAddEdge() {
    let toId = '';
    let rel: KnowledgeFeatureEdgeRel = 'related';
    const options = draft.graph.nodes
      .filter((n) => n.id !== node.id)
      .map((n) => ({
        value: n.id,
        label: `${KIND_LABEL[n.kind]} · ${n.title}`,
      }));
    Modal.confirm({
      title: '从当前节点新增边',
      content: (
        <Space direction="vertical" className="w-full mt-12px">
          <Select
            className="w-full"
            placeholder="目标节点"
            options={options}
            showSearch
            optionFilterProp="label"
            onChange={(v) => {
              toId = v;
            }}
          />
          <Select
            className="w-full"
            defaultValue={rel}
            options={REL_OPTIONS}
            onChange={(v) => {
              rel = v;
            }}
          />
        </Space>
      ),
      onOk: async () => {
        if (!toId) {
          antMessage.warning('请选择目标');
          throw new Error('to');
        }
        await run(() =>
          createKnowledgeDraftEdge(platformId, {
            from: node.id,
            to: toId,
            rel,
          }),
        );
        antMessage.success('已加边');
      },
    });
  }

  return (
    <Space direction="vertical" className="w-full" size={12}>
      <div>
        <Typography.Text type="secondary" className="text-12px!">
          {path || node.title}
        </Typography.Text>
        <div className="mt-6px">
          <Space wrap>
            <Tag
              color={
                node.kind === 'module'
                  ? 'blue'
                  : node.kind === 'page'
                    ? 'green'
                    : 'processing'
              }
            >
              {KIND_LABEL[node.kind]}
            </Tag>
            <Tag>{node.priority}</Tag>
            <Tag
              color={
                node.reviewStatus === 'accepted'
                  ? 'success'
                  : node.reviewStatus === 'rejected'
                    ? 'error'
                    : 'warning'
              }
            >
              {reviewLabel(node.reviewStatus)}
            </Tag>
            <Tag>置信 {node.confidence.toFixed(2)}</Tag>
            {node.autoReview?.autoAccepted ? (
              <Tag color="gold">自动接受</Tag>
            ) : null}
          </Space>
        </div>
      </div>

      {node.sourceDocumentIds?.length ? (
        <div>
          <Typography.Text type="secondary" className="text-12px!">
            来源文档（点击打开预览校对）
          </Typography.Text>
          <div className="mt-4px">
            <Space wrap size={4}>
              {node.sourceDocumentIds.map((id) => (
                <Tag
                  key={id}
                  icon={<LinkOutlined />}
                  color="blue"
                  className="cursor-pointer!"
                  onClick={() => openSourceDoc(id)}
                >
                  {docName(id)}
                </Tag>
              ))}
            </Space>
          </div>
        </div>
      ) : (
        <Typography.Text type="secondary" className="text-12px!">
          无来源文档（可能为手建节点）
        </Typography.Text>
      )}

      <div>
        <Typography.Text type="secondary" className="text-12px! block mb-4px">
          来源依据
        </Typography.Text>
        {quotes.length === 0 ? (
          <Typography.Text type="warning" className="text-12px!">
            缺摘录 — 建议拒绝或回源后再审
          </Typography.Text>
        ) : (
          <Space direction="vertical" size={6} className="w-full">
            {quotes.slice(0, 4).map((q, i) => (
              <div key={i} className="px-8px py-6px bg-#f7f8fa rounded-4px">
                <Typography.Paragraph className="mb-4px! text-12px!">
                  {q}
                </Typography.Paragraph>
                {primarySourceId ? (
                  <Typography.Link
                    className="text-12px!"
                    onClick={() => openSourceDoc(primarySourceId)}
                  >
                    打开来源校对
                  </Typography.Link>
                ) : null}
              </div>
            ))}
          </Space>
        )}
      </div>

      {node.reviewStatus === 'pending' ? (
        <Typography.Text type="secondary" className="text-12px!">
          待核对：确认无问题可放行，或拒绝。
        </Typography.Text>
      ) : null}
      {node.reviewStatus === 'accepted' ? (
        <Typography.Text type="secondary" className="text-12px!">
          当前已接受
          {node.autoReview?.autoAccepted ? '（自动审）' : ''}
          ，可改回待审后重判，或直接拒绝。
        </Typography.Text>
      ) : null}

      <Space wrap>
        {node.reviewStatus === 'accepted' ? (
          <Button
            icon={<RollbackOutlined />}
            disabled={busy}
            onClick={() => setReview('pending')}
          >
            改回待审
          </Button>
        ) : (
          <Button
            type="primary"
            icon={<CheckOutlined />}
            disabled={busy}
            onClick={() => setReview('accepted')}
          >
            无问题
          </Button>
        )}
        <Button
          danger
          icon={<CloseOutlined />}
          disabled={busy || node.reviewStatus === 'rejected'}
          onClick={() => setReview('rejected')}
        >
          拒绝
        </Button>
      </Space>

      <div>
        <Typography.Text type="secondary" className="text-12px! block mb-4px">
          标题
        </Typography.Text>
        <Input
          value={title}
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div>
        <Typography.Text type="secondary" className="text-12px! block mb-4px">
          摘要
        </Typography.Text>
        <Input.TextArea
          rows={3}
          value={summary}
          disabled={busy}
          onChange={(e) => setSummary(e.target.value)}
        />
      </div>
      {node.kind === 'page' ? (
        <div>
          <Typography.Text type="secondary" className="text-12px! block mb-4px">
            路由 hint
          </Typography.Text>
          <Input
            value={hintedPath}
            disabled={busy}
            placeholder="/path"
            onChange={(e) => setHintedPath(e.target.value)}
          />
        </div>
      ) : null}
      {node.kind !== 'module' ? (
        <div>
          <Typography.Text type="secondary" className="text-12px! block mb-4px">
            父级（contains）
          </Typography.Text>
          <Select
            className="w-full"
            allowClear
            disabled={busy}
            value={parentId}
            options={parentOptions}
            showSearch
            optionFilterProp="label"
            onChange={(v) => setParentId(v)}
            placeholder="未挂父级"
          />
        </div>
      ) : null}

      <Space wrap>
        <Button icon={<SaveOutlined />} disabled={busy} onClick={onSaveFields}>
          保存修改
        </Button>
        {canAddChild ? (
          <Button
            icon={<PlusOutlined />}
            disabled={busy}
            onClick={openAddChild}
          >
            加子节点
          </Button>
        ) : null}
        <Button disabled={busy} onClick={openAddEdge}>
          加边
        </Button>
        <Button
          danger
          icon={<DeleteOutlined />}
          disabled={busy}
          onClick={onDelete}
        >
          删除
        </Button>
      </Space>

      <Typography.Text type="secondary" className="text-11px!">
        标识 {node.featureId}
      </Typography.Text>
    </Space>
  );
}

/** 供右键菜单调用的快捷审阅 */
export async function quickReviewNode(
  platformId: string,
  nodeId: string,
  reviewStatus: KnowledgeReviewStatus,
): Promise<KnowledgeGraphDraft> {
  return reviewKnowledgeItems(platformId, [
    { kind: 'node', id: nodeId, reviewStatus },
  ]);
}
