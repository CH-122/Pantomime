import { useEffect, useState } from 'react';
import { Alert, Empty, Segmented, Space, Table, Tag, Typography } from 'antd';
import type {
  KnowledgeGraphDraft,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  getKnowledgeDraft,
  getPublishedKnowledge,
} from '../knowledgeApi';

export function RelationsPage({ system }: { system: ConnectedSystem }) {
  const [mode, setMode] = useState<'draft' | 'published'>('draft');
  const [draft, setDraft] = useState<KnowledgeGraphDraft | null>(null);
  const [published, setPublished] = useState<PlatformKnowledgePackage | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [d, p] = await Promise.all([
          getKnowledgeDraft(system.id),
          getPublishedKnowledge(system.id),
        ]);
        if (cancelled) return;
        setDraft(d);
        setPublished(p);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [system.id]);

  const edges =
    mode === 'draft'
      ? (draft?.graph.edges ?? []).filter((e) => e.reviewStatus !== 'rejected')
      : (published?.graph.edges ?? []);

  const nodeTitle = new Map(
    (mode === 'draft' ? draft?.graph.nodes : published?.graph.nodes)?.map(
      (n) => [n.id, n.title] as const,
    ) ?? [],
  );

  return (
    <div className="w-full">
      <div className="mb-16px flex flex-wrap items-center justify-between gap-12px">
        <div>
          <Typography.Title level={3} className="mb-4px!">
            关系 <Tag color="blue">{system.name}</Tag>
          </Typography.Title>
          <Typography.Text type="secondary">
            浏览功能之间的结构化边；草稿可含待审项，已发布仅含 accepted。
          </Typography.Text>
        </div>
        <Segmented
          value={mode}
          onChange={(v) => setMode(v as 'draft' | 'published')}
          options={[
            { label: '草稿', value: 'draft' },
            {
              label: published ? `已发布 (${published.version})` : '已发布',
              value: 'published',
            },
          ]}
        />
      </div>

      {error ? (
        <Alert
          className="mb-16px"
          type="error"
          showIcon
          message={error}
          closable
          onClose={() => setError(null)}
        />
      ) : null}

      <Table
        rowKey="id"
        size="middle"
        dataSource={edges}
        pagination={edges.length > 20 ? { pageSize: 20 } : false}
        locale={{ emptyText: <Empty description="暂无关系边" /> }}
        columns={[
          {
            title: '从',
            dataIndex: 'from',
            render: (id: string) => nodeTitle.get(id) ?? id,
          },
          {
            title: '关系',
            dataIndex: 'rel',
            width: 140,
            render: (rel: string) => <Tag>{rel}</Tag>,
          },
          {
            title: '到',
            dataIndex: 'to',
            render: (id: string) => nodeTitle.get(id) ?? id,
          },
          {
            title: '置信',
            dataIndex: 'confidence',
            width: 100,
            render: (n: number) => n.toFixed(2),
          },
          {
            title: '优先级',
            dataIndex: 'priority',
            width: 90,
            render: (p: string) => <Tag color={p === 'P0' ? 'red' : 'default'}>{p}</Tag>,
          },
          ...(mode === 'draft'
            ? [
                {
                  title: '状态',
                  dataIndex: 'reviewStatus',
                  width: 110,
                  render: (s: string) => (
                    <Space>
                      <Tag>{s}</Tag>
                    </Space>
                  ),
                },
              ]
            : []),
        ]}
      />
    </div>
  );
}
