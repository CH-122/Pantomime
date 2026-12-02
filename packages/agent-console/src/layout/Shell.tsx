import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Breadcrumb,
  Layout,
  Menu,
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
import type { ConnectedSystem } from '../context/SystemContext';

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
      <Header
        className="sticky top-0 z-20 flex items-center justify-between px-20px! border-b border-line"
        style={{
          height: 64,
          lineHeight: 'normal',
          overflow: 'visible',
        }}
      >
        <Link
          to={systemsPath()}
          className="flex items-center gap-10px text-ink no-underline min-w-0"
        >
          <span
            className="w-8px h-22px rounded-3px bg-gradient-to-b from-#3d7de8 to-accent shrink-0"
            aria-hidden
          />
          <span className="flex items-baseline gap-8px min-w-0">
            <span className="text-16px font-600 whitespace-nowrap">
              Pantomime Console
            </span>
            <span className="text-12px text-muted whitespace-nowrap">
              系统知识库
            </span>
          </span>
        </Link>

        {inSystem && activeSystem ? (
          <Breadcrumb
            className="min-w-0"
            items={[
              { title: <Link to={systemsPath()}>对接系统</Link> },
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
          <Tag icon={<BookOutlined />} className="m-0!">
            URL 可分享 · 刷新保持位置
          </Tag>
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
                <div className="text-14px font-600 mb-6px">
                  {activeSystem.name}
                </div>
                <Typography.Text code copyable>
                  {activeSystem.id}
                </Typography.Text>
                {activeSystem.baseUrl ? (
                  <div className="mt-6px text-12px text-muted break-all leading-20px">
                    {activeSystem.baseUrl}
                  </div>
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
          {children}
        </Content>
      </Layout>
    </Layout>
  );
}
