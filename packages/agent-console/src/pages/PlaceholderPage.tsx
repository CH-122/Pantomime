import { Card, Tag, Typography } from 'antd';
import type { ConnectedSystem } from '../context/SystemContext';

interface PlaceholderPageProps {
  system: ConnectedSystem;
  title: string;
  purpose: string;
  agentRole: string;
}

export function PlaceholderPage({
  system,
  title,
  purpose,
  agentRole,
}: PlaceholderPageProps) {
  return (
    <div className="page-scroll w-full">
      <Typography.Title level={3} className="mb-8px!">
        {title} <Tag>{system.name}</Tag>
      </Typography.Title>
      <Typography.Paragraph type="secondary">{purpose}</Typography.Paragraph>
      <Card>
        <Tag color="orange">即将推出</Tag>
        <Typography.Paragraph className="mt-12px! mb-0!">
          <Typography.Text strong>与 Agent 决策的关系：</Typography.Text>
          {agentRole}
        </Typography.Paragraph>
      </Card>
    </div>
  );
}
