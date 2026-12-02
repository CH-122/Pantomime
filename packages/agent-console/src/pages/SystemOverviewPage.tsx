import { Link } from 'react-router-dom';
import { Card, Col, Row, Space, Tag, Typography } from 'antd';
import type { ConnectedSystem } from '../data/mockSystems';
import { SYSTEM_NAV_GROUPS, systemPath } from '../navigation';

export function SystemOverviewPage({ system }: { system: ConnectedSystem }) {
  return (
    <div className="w-full">
      <div className="mb-20px">
        <Typography.Title level={3} className="mb-8px!">
          {system.name}
        </Typography.Title>
        <Space wrap size={8}>
          <Typography.Text type="secondary">platformId</Typography.Text>
          <Typography.Text code copyable>
            {system.id}
          </Typography.Text>
          {system.baseUrl ? (
            <Typography.Text type="secondary">{system.baseUrl}</Typography.Text>
          ) : null}
        </Space>
        <Typography.Paragraph type="secondary" className="mt-8px! mb-0!">
          {system.description}
        </Typography.Paragraph>
      </div>

      {SYSTEM_NAV_GROUPS.filter((g) => g.id !== 'home').map((group) => (
        <div key={group.id} className="mb-24px">
          <Typography.Title level={5} type="secondary" className="mb-12px!">
            {group.label}
          </Typography.Title>
          <Row gutter={[16, 16]}>
            {group.items.map((mod) => (
              <Col key={mod.id} xs={24} sm={12} lg={8} xl={6}>
                {mod.soon ? (
                  <Card size="small" className="h-full opacity-70">
                    <Space direction="vertical" size={8}>
                      <Space>
                        <Typography.Text strong>{mod.label}</Typography.Text>
                        <Tag>即将推出</Tag>
                      </Space>
                      <Typography.Paragraph
                        type="secondary"
                        className="mb-0!"
                      >
                        {mod.description}
                      </Typography.Paragraph>
                    </Space>
                  </Card>
                ) : (
                  <Link
                    to={systemPath(system.id, mod.id)}
                    className="block no-underline h-full"
                  >
                    <Card hoverable size="small" className="h-full">
                      <Space direction="vertical" size={8}>
                        <Space>
                          <Typography.Text strong>{mod.label}</Typography.Text>
                          <Tag color="blue">打开</Tag>
                        </Space>
                        <Typography.Paragraph
                          type="secondary"
                          className="mb-0!"
                        >
                          {mod.description}
                        </Typography.Paragraph>
                      </Space>
                    </Card>
                  </Link>
                )}
              </Col>
            ))}
          </Row>
        </div>
      ))}
    </div>
  );
}
