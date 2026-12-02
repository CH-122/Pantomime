import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Breadcrumb,
  Layout,
  Menu,
  Space,
  Tag,
  Typography,
  theme,
} from 'antd';
import {
  ApartmentOutlined,
  ArrowLeftOutlined,
  BookOutlined,
  ClusterOutlined,
  CodeOutlined,
  DeploymentUnitOutlined,
  FileTextOutlined,
  PartitionOutlined,
} from '@ant-design/icons';
import {
  SYSTEM_NAV_GROUPS,
  sectionLabel,
  systemsPath,
  systemPath,
  type SystemSection,
} from '../navigation';
import type { ConnectedSystem } from '../data/mockSystems';

const { Header, Sider, Content } = Layout;

interface ShellProps {
  activeSystem: ConnectedSystem | null;
  section: SystemSection | null;
  children: ReactNode;
}

const SECTION_ICON: Record<SystemSection, ReactNode> = {
  overview: <ApartmentOutlined />,
  requirements: <FileTextOutlined />,
  relations: <PartitionOutlined />,
  graph: <ClusterOutlined />,
  manifest: <DeploymentUnitOutlined />,
  code: <CodeOutlined />,
};

export function Shell({ activeSystem, section, children }: ShellProps) {
  const navigate = useNavigate();
  const { token } = theme.useToken();
  const inSystem = Boolean(activeSystem);

  const menuItems = SYSTEM_NAV_GROUPS.map((group) => ({
    type: 'group' as const,
    key: group.id,
    label: group.label,
    children: group.items.map((item) => ({
      key: item.id,
      icon: SECTION_ICON[item.id],
      label: item.label,
      disabled: Boolean(item.soon),
      title: item.description,
    })),
  }));

  return (
    <Layout className="min-h-100vh">
      <Header className="sticky top-0 z-20 flex items-center justify-between px-20px! border-b border-line backdrop-blur-12px">
        <Link
          to={systemsPath()}
          className="flex items-center gap-12px text-ink no-underline"
        >
          <span
            className="w-8px h-24px rounded-3px bg-gradient-to-b from-#3d7de8 to-accent"
            aria-hidden
          />
          <Space direction="vertical" size={0}>
            <Typography.Text strong className="text-16px! leading-tight">
              Pantomime Console
            </Typography.Text>
            <Typography.Text type="secondary" className="text-12px!">
              系统知识库
            </Typography.Text>
          </Space>
        </Link>

        {inSystem && activeSystem ? (
          <Breadcrumb
            items={[
              {
                title: <Link to={systemsPath()}>对接系统</Link>,
              },
              {
                title: (
                  <Link to={systemPath(activeSystem.id, 'overview')}>
                    {activeSystem.name}
                  </Link>
                ),
              },
              ...(section && section !== 'overview'
                ? [{ title: sectionLabel(section) }]
                : []),
            ]}
          />
        ) : (
          <Tag icon={<BookOutlined />}>URL 可分享 · 刷新保持位置</Tag>
        )}
      </Header>

      <Layout>
        {inSystem && activeSystem ? (
          <Sider
            width={240}
            breakpoint="lg"
            collapsedWidth={0}
            className="border-r border-line!"
            style={{ background: token.colorBgContainer }}
          >
            <div className="p-12px">
              <Typography.Link
                onClick={() => navigate(systemsPath())}
                className="inline-flex items-center gap-6px mb-12px"
              >
                <ArrowLeftOutlined /> 全部系统
              </Typography.Link>
              <div
                className="mb-12px p-12px rounded-8px"
                style={{
                  background: token.colorFillAlter,
                  border: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <Typography.Text strong>{activeSystem.name}</Typography.Text>
                <div>
                  <Typography.Text code copyable>
                    {activeSystem.id}
                  </Typography.Text>
                </div>
                {activeSystem.baseUrl ? (
                  <Typography.Paragraph
                    type="secondary"
                    ellipsis
                    className="mb-0! mt-4px! text-12px!"
                  >
                    {activeSystem.baseUrl}
                  </Typography.Paragraph>
                ) : null}
              </div>
              <Menu
                mode="inline"
                selectedKeys={section ? [section] : []}
                items={menuItems}
                onClick={({ key }) => {
                  if (!activeSystem) return;
                  navigate(systemPath(activeSystem.id, key as SystemSection));
                }}
                style={{ borderInlineEnd: 0, background: 'transparent' }}
              />
            </div>
          </Sider>
        ) : null}

        <Content className="p-20px md:p-24px w-full min-w-0">
          <div className="w-full max-w-none">{children}</div>
        </Content>
      </Layout>
    </Layout>
  );
}
