import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Drawer,
  Empty,
  Space,
  Spin,
  Tag,
  Typography,
} from 'antd';
import type {
  DocumentExtractChangeItem,
  DocumentExtractChangeKind,
  DocumentExtractImpact,
  KnowledgeDocumentMeta,
} from '@pantomime/agent-protocol';
import { getKnowledgeDocumentImpact } from '../knowledgeApi';

const CHANGE_LABEL: Record<DocumentExtractChangeKind, string> = {
  created: '新建',
  reinforced: '补强',
  updated: '更新',
  conflict: '冲突',
};

const CHANGE_COLOR: Record<DocumentExtractChangeKind, string> = {
  created: 'success',
  reinforced: 'blue',
  updated: 'warning',
  conflict: 'error',
};

const TARGET_LABEL = {
  node: '节点',
  edge: '边',
  mention: '提及',
} as const;

const CHANGE_ORDER: DocumentExtractChangeKind[] = [
  'conflict',
  'created',
  'updated',
  'reinforced',
];

interface DocumentImpactDrawerProps {
  open: boolean;
  platformId: string;
  document: KnowledgeDocumentMeta | null;
  onClose: () => void;
  onGotoReview: (documentId: string) => void;
  onVerifyNode: (nodeId: string, title: string) => void;
}

export function DocumentImpactDrawer({
  open,
  platformId,
  document,
  onClose,
  onGotoReview,
  onVerifyNode,
}: DocumentImpactDrawerProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [impact, setImpact] = useState<DocumentExtractImpact | null>(null);

  useEffect(() => {
    if (!open || !document) {
      setImpact(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void getKnowledgeDocumentImpact(platformId, document.id)
      .then((data) => {
        if (!cancelled) setImpact(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setImpact(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, platformId, document]);

  const grouped = useMemo(() => {
    const map = new Map<DocumentExtractChangeKind, DocumentExtractChangeItem[]>();
    for (const kind of CHANGE_ORDER) map.set(kind, []);
    for (const item of impact?.changes ?? []) {
      map.get(item.change)?.push(item);
    }
    return map;
  }, [impact]);

  const summary = impact?.summary ?? document?.extractImpactSummary;

  return (
    <Drawer
      title={document ? `抽取贡献 · ${document.filename}` : '抽取贡献'}
      width={520}
      open={open}
      onClose={onClose}
      destroyOnClose
      extra={
        document ? (
          <Button
            type="primary"
            size="small"
            onClick={() => onGotoReview(document.id)}
          >
            在审阅中筛选
          </Button>
        ) : null
      }
    >
      {loading ? (
        <div className="py-48px text-center">
          <Spin />
        </div>
      ) : error ? (
        <Alert type="warning" showIcon message={error} />
      ) : !impact ? (
        <Empty description="暂无贡献记录" />
      ) : (
        <Space direction="vertical" className="w-full" size={16}>
          <div>
            <Space wrap size={6}>
              <Tag color="success">新建 {summary?.created ?? 0}</Tag>
              <Tag color="blue">补强 {summary?.reinforced ?? 0}</Tag>
              <Tag color="warning">更新 {summary?.updated ?? 0}</Tag>
              <Tag color="error">冲突 {summary?.conflict ?? 0}</Tag>
            </Space>
            <Typography.Paragraph
              type="secondary"
              className="mb-0! mt-8px text-12px!"
            >
              相对合并前草稿；记录于{' '}
              {new Date(impact.extractedAt).toLocaleString()}
            </Typography.Paragraph>
          </div>

          {impact.changes.length === 0 ? (
            <Empty description="本次抽取未写入可见贡献（可能被近重复吞并）" />
          ) : (
            CHANGE_ORDER.map((kind) => {
              const items = grouped.get(kind) ?? [];
              if (items.length === 0) return null;
              return (
                <div key={kind}>
                  <Typography.Text strong className="mb-8px block">
                    <Tag color={CHANGE_COLOR[kind]}>{CHANGE_LABEL[kind]}</Tag>
                    {items.length}
                  </Typography.Text>
                  <Space direction="vertical" className="w-full" size={8}>
                    {items.map((item) => (
                      <ImpactChangeCard
                        key={`${item.target}-${item.id}-${item.change}`}
                        item={item}
                        onVerifyNode={onVerifyNode}
                      />
                    ))}
                  </Space>
                </div>
              );
            })
          )}
        </Space>
      )}
    </Drawer>
  );
}

function ImpactChangeCard({
  item,
  onVerifyNode,
}: {
  item: DocumentExtractChangeItem;
  onVerifyNode: (nodeId: string, title: string) => void;
}) {
  const after = item.after;
  const before = item.before;
  const showDiff =
    item.change === 'updated' || item.change === 'conflict';

  return (
    <div className="rounded-6px border border-solid border-[#eee] px-12px py-10px">
      <div className="mb-4px flex flex-wrap items-center gap-6px">
        <Tag className="mr-0!">{TARGET_LABEL[item.target]}</Tag>
        {item.kind ? <Tag className="mr-0!">{item.kind}</Tag> : null}
        {item.rel ? <Tag className="mr-0!">{item.rel}</Tag> : null}
        {after?.priority ? (
          <Tag className="mr-0!">{after.priority}</Tag>
        ) : null}
        <Typography.Text className="text-13px!">{item.title}</Typography.Text>
      </div>
      {showDiff && before?.summary !== after?.summary ? (
        <Typography.Paragraph type="secondary" className="mb-4px! text-12px!">
          {before?.summary
            ? `原：${before.summary.slice(0, 120)}${before.summary.length > 120 ? '…' : ''}`
            : '原：（无摘要）'}
          <br />
          {after?.summary
            ? `现：${after.summary.slice(0, 120)}${after.summary.length > 120 ? '…' : ''}`
            : '现：（无摘要）'}
        </Typography.Paragraph>
      ) : after?.summary ? (
        <Typography.Paragraph type="secondary" className="mb-4px! text-12px!">
          {after.summary.slice(0, 160)}
          {after.summary.length > 160 ? '…' : ''}
        </Typography.Paragraph>
      ) : null}
      {item.target === 'node' ? (
        <Button
          size="small"
          type="link"
          className="h-auto! p-0!"
          onClick={() => onVerifyNode(item.id, item.title)}
        >
          核验此节点
        </Button>
      ) : null}
    </div>
  );
}

export function formatImpactSummaryTags(
  summary: KnowledgeDocumentMeta['extractImpactSummary'],
): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.created) parts.push(`+${summary.created}`);
  if (summary.reinforced) parts.push(`~${summary.reinforced}`);
  if (summary.updated) parts.push(`△${summary.updated}`);
  if (summary.conflict) parts.push(`!${summary.conflict}`);
  return parts.length ? parts.join(' ') : '0';
}
