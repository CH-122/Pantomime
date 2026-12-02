import { Link } from 'react-router-dom';
import { Card, Col, Row, Space, Tag, Typography } from 'antd';
import { ArrowRightOutlined } from '@ant-design/icons';
import type { ConnectedSystem } from '../data/mockSystems';
import { useSystemContext } from '../context/SystemContext';
import { systemPath } from '../navigation';

export function SystemsPage() {
  const { systems } = useSystemContext();

  return (
    <div className="w-full">
      <div className="mb-20px">
        <Typography.Title level={3} className="mb-8px!">
          对接系统
        </Typography.Title>
        <Typography.Paragraph type="secondary" className="mb-0! max-w-720px">
          选择宿主平台后管理知识库与治理资产。每个系统有独立 URL，刷新与分享可保持当前位置。
        </Typography.Paragraph>
      </div>

      <Row gutter={[16, 16]}>
        {systems.map((sys) => (
          <Col key={sys.id} xs={24} sm={12} xl={8} xxl={6}>
            <SystemCard system={sys} />
          </Col>
        ))}
      </Row>
    </div>
  );
}

function SystemCard({ system }: { system: ConnectedSystem }) {
  return (
    <Link to={systemPath(system.id, 'overview')} className="block no-underline">
      <Card
        hoverable
        className="h-full"
        title={system.name}
        extra={
          <Tag color="blue">
            进入 <ArrowRightOutlined />
          </Tag>
        }
      >
        <Space direction="vertical" size={8} className="w-full">
          <Typography.Text code>{system.id}</Typography.Text>
          {system.baseUrl ? (
            <Typography.Text type="secondary" ellipsis>
              {system.baseUrl}
            </Typography.Text>
          ) : null}
          <Typography.Paragraph type="secondary" className="mb-0!">
            {system.description}
          </Typography.Paragraph>
        </Space>
      </Card>
    </Link>
  );
}
