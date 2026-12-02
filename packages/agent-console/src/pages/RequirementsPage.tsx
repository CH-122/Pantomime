import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Empty,
  Row,
  Space,
  Table,
  Tag,
  Typography,
  Upload,
  message as antMessage,
} from 'antd';
import {
  CheckOutlined,
  CloseOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  EyeOutlined,
  ReloadOutlined,
  SendOutlined,
} from '@ant-design/icons';
import type {
  KnowledgeDocumentMeta,
  KnowledgeGraphDraft,
  KnowledgePriority,
  KnowledgeReviewStatus,
} from '@pantomime/agent-protocol';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  batchReviewKnowledge,
  deleteKnowledgeDocument,
  getKnowledgeDocument,
  getKnowledgeDraft,
  listKnowledgeDocuments,
  publishKnowledge,
  reprocessKnowledgeDocument,
  reviewKnowledgeItems,
  uploadKnowledgeDocument,
} from '../knowledgeApi';

const PRIORITIES: KnowledgePriority[] = ['P0', 'P1', 'P2', 'P3'];

export function RequirementsPage({ system }: { system: ConnectedSystem }) {
  const [docs, setDocs] = useState<KnowledgeDocumentMeta[]>([]);
  const [draft, setDraft] = useState<KnowledgeGraphDraft | null>(null);
  const [priorityTab, setPriorityTab] = useState<KnowledgePriority>('P0');
  const [preview, setPreview] = useState<string>('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showMentions, setShowMentions] = useState(false);

  const refresh = useCallback(async () => {
    const [d, g] = await Promise.all([
      listKnowledgeDocuments(system.id),
      getKnowledgeDraft(system.id),
    ]);
    setDocs(d);
    setDraft(g);
  }, [system.id]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setError(null);
        await refresh();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  useEffect(() => {
    const pending = docs.some((d) =>
      ['pending', 'parsing', 'extracting'].includes(d.parseStatus),
    );
    if (!pending) return;
    const t = window.setInterval(() => {
      void refresh().catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(t);
  }, [docs, refresh]);

  const pendingCounts = useMemo(() => {
    const counts: Record<KnowledgePriority, number> = {
      P0: 0,
      P1: 0,
      P2: 0,
      P3: 0,
    };
    if (!draft) return counts;
    for (const n of draft.graph.nodes) {
      if (n.reviewStatus === 'pending') counts[n.priority] += 1;
    }
    for (const e of draft.graph.edges) {
      if (e.reviewStatus === 'pending') counts[e.priority] += 1;
    }
    return counts;
  }, [draft]);

  const reviewNodes =
    draft?.graph.nodes.filter(
      (n) => n.reviewStatus === 'pending' && n.priority === priorityTab,
    ) ?? [];
  const reviewEdges =
    draft?.graph.edges.filter(
      (e) => e.reviewStatus === 'pending' && e.priority === priorityTab,
    ) ?? [];
  const reviewMentions =
    showMentions && draft
      ? draft.pageMentions.filter(
          (m) => m.reviewStatus === 'pending' && m.priority === priorityTab,
        )
      : [];

  async function onUpload(file: File) {
    setBusy(true);
    setError(null);
    try {
      await uploadKnowledgeDocument(system.id, file);
      antMessage.success(`已上传 ${file.name}，正在解析/抽取…`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
    return false;
  }

  async function openPreview(docId: string) {
    try {
      const doc = await getKnowledgeDocument(system.id, docId);
      setPreview(doc.parsedText || '（尚无解析文本）');
      setPreviewOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function setStatus(
    kind: 'node' | 'edge' | 'mention',
    id: string,
    reviewStatus: KnowledgeReviewStatus,
  ) {
    setBusy(true);
    setError(null);
    try {
      const next = await reviewKnowledgeItems(system.id, [
        { kind, id, reviewStatus },
      ]);
      setDraft(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function batch(reviewStatus: KnowledgeReviewStatus) {
    setBusy(true);
    setError(null);
    try {
      const next = await batchReviewKnowledge(
        system.id,
        priorityTab,
        reviewStatus,
        showMentions,
      );
      setDraft(next);
      antMessage.success(`已对本档 ${priorityTab} 批量标记为 ${reviewStatus}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onPublish() {
    if (pendingCounts.P0 > 0) {
      const ok = window.confirm(
        `仍有 ${pendingCounts.P0} 条 P0 未处理，确定发布？（正式版仅含已接受项）`,
      );
      if (!ok) return;
    } else {
      const ok = window.confirm('确认发布当前草稿中全部已接受的功能与关系？');
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      const pkg = await publishKnowledge(system.id);
      antMessage.success(
        `已发布知识包 ${pkg.version}（${pkg.graph.nodes.length} 个功能）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const docColumns = [
    {
      title: '文件',
      dataIndex: 'filename',
      key: 'filename',
      ellipsis: true,
    },
    {
      title: '状态',
      dataIndex: 'parseStatus',
      key: 'parseStatus',
      width: 160,
      render: (status: string, row: KnowledgeDocumentMeta) => (
        <Space direction="vertical" size={0}>
          <Tag color={statusColor(status)}>{status}</Tag>
          {row.error ? (
            <Typography.Text type="danger" className="text-12px!">
              {row.error}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '大小',
      dataIndex: 'sizeBytes',
      key: 'sizeBytes',
      width: 100,
      render: (n: number) => `${Math.round(n / 1024)} KB`,
    },
    {
      title: '操作',
      key: 'actions',
      width: 260,
      render: (_: unknown, row: KnowledgeDocumentMeta) => (
        <Space wrap>
          <Button
            size="small"
            icon={<EyeOutlined />}
            onClick={() => void openPreview(row.id)}
          >
            预览
          </Button>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            disabled={busy}
            onClick={() =>
              void reprocessKnowledgeDocument(system.id, row.id)
                .then(refresh)
                .catch((err) =>
                  setError(err instanceof Error ? err.message : String(err)),
                )
            }
          >
            重处理
          </Button>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={busy}
            onClick={() =>
              void deleteKnowledgeDocument(system.id, row.id)
                .then(refresh)
                .catch((err) =>
                  setError(err instanceof Error ? err.message : String(err)),
                )
            }
          >
            删除
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <div className="w-full">
      <div className="mb-16px flex flex-wrap items-start justify-between gap-12px">
        <div>
          <Typography.Title level={3} className="mb-4px!">
            需求文档{' '}
            <Tag color="blue">{system.name}</Tag>
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mb-0! max-w-880px">
            上传业务/产品文档，自动解析分块并抽取功能关系草稿；按优先级审阅后手动发布。
          </Typography.Paragraph>
        </div>
        <Upload
          accept=".md,.txt,.docx,.pdf"
          showUploadList={false}
          beforeUpload={(file) => {
            void onUpload(file);
            return false;
          }}
          disabled={busy}
        >
          <Button type="primary" icon={<CloudUploadOutlined />} loading={busy}>
            上传文档
          </Button>
        </Upload>
      </div>

      {error ? (
        <Alert
          className="mb-16px"
          type="error"
          showIcon
          closable
          message="请求失败"
          description={
            <div>
              <div>{error}</div>
              <Typography.Paragraph type="secondary" className="mb-0! mt-8px!">
                若为新建库，请先执行 <Typography.Text code>db/init/003_knowledge.sql</Typography.Text>
                ，或临时开启 <Typography.Text code>TYPEORM_SYNC=true</Typography.Text> 后重启
                server。
              </Typography.Paragraph>
            </div>
          }
          onClose={() => setError(null)}
        />
      ) : null}

      <Row gutter={[16, 16]}>
        <Col span={24}>
          <Card title="文档" size="small">
            <Table
              rowKey="id"
              size="middle"
              pagination={docs.length > 8 ? { pageSize: 8 } : false}
              dataSource={docs}
              columns={docColumns}
              locale={{
                emptyText: <Empty description="尚未上传文档" />,
              }}
            />
            {previewOpen ? (
              <Card
                size="small"
                className="mt-12px"
                title="解析预览"
                extra={
                  <Button type="link" onClick={() => setPreviewOpen(false)}>
                    关闭
                  </Button>
                }
              >
                <pre className="m-0 max-h-280px overflow-auto text-12px whitespace-pre-wrap bg-#fafafa p-12px rounded-8px">
                  {preview}
                </pre>
              </Card>
            ) : null}
          </Card>
        </Col>

        <Col span={24}>
          <Card
            size="small"
            title="优先级审阅"
            extra={
              <Space wrap>
                <Checkbox
                  checked={showMentions}
                  onChange={(e) => setShowMentions(e.target.checked)}
                >
                  显示页面提及
                </Checkbox>
                <Button
                  disabled={busy}
                  icon={<CheckOutlined />}
                  onClick={() => void batch('accepted')}
                >
                  本档批量接受
                </Button>
                <Button
                  disabled={busy}
                  icon={<CloseOutlined />}
                  onClick={() => void batch('rejected')}
                >
                  本档批量拒绝
                </Button>
                <Button
                  type="primary"
                  disabled={busy}
                  icon={<SendOutlined />}
                  onClick={() => void onPublish()}
                >
                  手动发布
                </Button>
              </Space>
            }
          >
            <Space wrap className="mb-16px">
              {PRIORITIES.map((p) => (
                <Button
                  key={p}
                  type={priorityTab === p ? 'primary' : 'default'}
                  onClick={() => setPriorityTab(p)}
                >
                  {p}
                  <Tag className="ml-6px mr-0!">{pendingCounts[p]}</Tag>
                </Button>
              ))}
            </Space>

            {!draft ? (
              <Empty description="暂无草稿。上传文档并完成抽取后出现。" />
            ) : (
              <Row gutter={[16, 16]}>
                <Col xs={24} xl={12}>
                  <ReviewCard
                    title="功能节点"
                    empty="本档无待确认功能"
                    items={reviewNodes.map((n) => ({
                      id: n.id,
                      title: n.title,
                      desc: `${n.featureId} · conf ${n.confidence.toFixed(2)}`,
                      body: n.summary,
                    }))}
                    busy={busy}
                    onAccept={(id) => void setStatus('node', id, 'accepted')}
                    onReject={(id) => void setStatus('node', id, 'rejected')}
                  />
                </Col>
                <Col xs={24} xl={12}>
                  <ReviewCard
                    title="关系边"
                    empty="本档无待确认关系"
                    items={reviewEdges.map((e) => ({
                      id: e.id,
                      title: `${e.from} —${e.rel}→ ${e.to}`,
                      desc: `conf ${e.confidence.toFixed(2)}`,
                    }))}
                    busy={busy}
                    onAccept={(id) => void setStatus('edge', id, 'accepted')}
                    onReject={(id) => void setStatus('edge', id, 'rejected')}
                  />
                </Col>
                {showMentions ? (
                  <Col span={24}>
                    <ReviewCard
                      title="页面提及"
                      empty="本档无待确认页面提及"
                      items={reviewMentions.map((m) => ({
                        id: m.id,
                        title: m.label,
                        desc: m.hintedPath,
                      }))}
                      busy={busy}
                      onAccept={(id) =>
                        void setStatus('mention', id, 'accepted')
                      }
                      onReject={(id) =>
                        void setStatus('mention', id, 'rejected')
                      }
                    />
                  </Col>
                ) : null}
              </Row>
            )}
          </Card>
        </Col>
      </Row>
    </div>
  );
}

function statusColor(status: string): string {
  if (status === 'draft_ready') return 'success';
  if (status === 'failed') return 'error';
  if (status === 'extracting' || status === 'parsing') return 'processing';
  return 'default';
}

function ReviewCard({
  title,
  empty,
  items,
  busy,
  onAccept,
  onReject,
}: {
  title: string;
  empty: string;
  items: Array<{ id: string; title: string; desc?: string; body?: string }>;
  busy: boolean;
  onAccept: (id: string) => void;
  onReject: (id: string) => void;
}) {
  return (
    <Card type="inner" size="small" title={title}>
      {items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={empty} />
      ) : (
        <Space direction="vertical" className="w-full" size={12}>
          {items.map((item) => (
            <div
              key={item.id}
              className="flex justify-between gap-12px items-start pb-12px border-b border-line last:border-b-0 last:pb-0"
            >
              <div className="min-w-0">
                <Typography.Text strong>{item.title}</Typography.Text>
                {item.desc ? (
                  <div>
                    <Typography.Text type="secondary" className="text-12px!">
                      {item.desc}
                    </Typography.Text>
                  </div>
                ) : null}
                {item.body ? (
                  <Typography.Paragraph className="mb-0! mt-4px!">
                    {item.body}
                  </Typography.Paragraph>
                ) : null}
              </div>
              <Space>
                <Button
                  size="small"
                  type="primary"
                  ghost
                  disabled={busy}
                  onClick={() => onAccept(item.id)}
                >
                  接受
                </Button>
                <Button
                  size="small"
                  danger
                  disabled={busy}
                  onClick={() => onReject(item.id)}
                >
                  拒绝
                </Button>
              </Space>
            </div>
          ))}
        </Space>
      )}
    </Card>
  );
}
