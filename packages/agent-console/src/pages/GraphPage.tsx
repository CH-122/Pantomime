import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Card,
  Checkbox,
  Empty,
  Segmented,
  Space,
  Tag,
  Typography,
} from 'antd';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type {
  KnowledgeGraphDraft,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';
import type { ConnectedSystem } from '../context/SystemContext';
import {
  getKnowledgeDraft,
  getPublishedKnowledge,
} from '../knowledgeApi';

export function GraphPage({ system }: { system: ConnectedSystem }) {
  const [mode, setMode] = useState<'draft' | 'published'>('draft');
  const [showMentions, setShowMentions] = useState(false);
  const [draft, setDraft] = useState<KnowledgeGraphDraft | null>(null);
  const [published, setPublished] = useState<PlatformKnowledgePackage | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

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

  const graph = mode === 'draft' ? draft?.graph : published?.graph;
  const mentions =
    mode === 'draft' ? draft?.pageMentions : published?.pageMentions;

  const { nodes, edges } = useMemo(() => {
    if (!graph) return { nodes: [] as Node[], edges: [] as Edge[] };

    const featureNodes = graph.nodes.filter((n) =>
      mode === 'published' ? true : n.reviewStatus !== 'rejected',
    );

    const laid: Node[] = featureNodes.map((n, i) => {
      const col = i % 5;
      const row = Math.floor(i / 5);
      return {
        id: n.id,
        position: { x: col * 240, y: row * 120 },
        data: {
          label: `${n.title}\n[${n.priority}/${n.reviewStatus}]`,
        },
        style: {
          border:
            n.reviewStatus === 'pending'
              ? '1px dashed #c47b2c'
              : '1px solid #2f5f9f',
          borderRadius: 8,
          padding: 8,
          fontSize: 12,
          width: 200,
          background: n.priority === 'P0' ? '#fff4e8' : '#f7fafc',
          whiteSpace: 'pre-wrap' as const,
        },
      };
    });

    if (showMentions && mentions) {
      mentions
        .filter((m) =>
          mode === 'published' ? true : m.reviewStatus !== 'rejected',
        )
        .forEach((m, i) => {
          laid.push({
            id: m.id,
            position: { x: (i % 5) * 240, y: 420 + Math.floor(i / 5) * 90 },
            data: { label: m.label },
            style: {
              border: '1px dashed #8899aa',
              borderRadius: 8,
              padding: 6,
              fontSize: 11,
              width: 160,
              color: '#667',
              background: '#f3f5f7',
            },
          });
        });
    }

    const flowEdges: Edge[] = graph.edges
      .filter((e) =>
        mode === 'published' ? true : e.reviewStatus !== 'rejected',
      )
      .map((e) => ({
        id: e.id,
        source: e.from,
        target: e.to,
        label: e.rel,
        style: {
          stroke: e.reviewStatus === 'pending' ? '#c47b2c' : '#4a6fa5',
          strokeDasharray: e.reviewStatus === 'pending' ? '4 4' : undefined,
        },
      }));

    return { nodes: laid, edges: flowEdges };
  }, [graph, mentions, mode, showMentions]);

  const selectedNode = graph?.nodes.find((n) => n.id === selected);

  return (
    <div className="w-full">
      <div className="mb-16px flex flex-wrap items-center justify-between gap-12px">
        <div>
          <Typography.Title level={3} className="mb-4px!">
            图谱 <Tag color="blue">{system.name}</Tag>
          </Typography.Title>
          <Typography.Text type="secondary">
            可视化功能关系；草稿按优先级着色，页面提及默认隐藏。
          </Typography.Text>
        </div>
        <Space wrap>
          <Segmented
            value={mode}
            onChange={(v) => setMode(v as 'draft' | 'published')}
            options={[
              { label: '草稿', value: 'draft' },
              { label: '已发布', value: 'published' },
            ]}
          />
          <Checkbox
            checked={showMentions}
            onChange={(e) => setShowMentions(e.target.checked)}
          >
            显示页面提及
          </Checkbox>
        </Space>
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

      {!graph || graph.nodes.length === 0 ? (
        <Card>
          <Empty description="暂无图谱数据。请先在「需求文档」上传并抽取。" />
        </Card>
      ) : (
        <Card styles={{ body: { padding: 0 } }}>
          <div className="h-620px w-full">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              fitView
              onNodeClick={(_, node) => setSelected(node.id)}
              nodesDraggable
              proOptions={{ hideAttribution: true }}
            >
              <Background />
              <MiniMap />
              <Controls />
            </ReactFlow>
          </div>
        </Card>
      )}

      {selectedNode ? (
        <Card className="mt-16px" size="small" title={selectedNode.title}>
          <Space wrap>
            <Typography.Text code>{selectedNode.featureId}</Typography.Text>
            <Tag>{selectedNode.priority}</Tag>
            <Tag>{selectedNode.reviewStatus}</Tag>
            <Typography.Text type="secondary">
              conf {selectedNode.confidence.toFixed(2)}
            </Typography.Text>
          </Space>
          {selectedNode.summary ? (
            <Typography.Paragraph className="mt-12px! mb-0!">
              {selectedNode.summary}
            </Typography.Paragraph>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
