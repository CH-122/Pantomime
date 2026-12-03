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
  HistoryOutlined,
  ToolOutlined,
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
  graph: <ClusterOutlined />,
  manifest: <DeploymentUnitOutlined />,
  traces: <HistoryOutlined />,
  advanced: <ToolOutlined />,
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
    <Layout className="h-100vh overflow-hidden">
      <Header
        className="z-20 flex items-center justify-between px-20px! border-b border-line shrink-0"
        style={{
          height: 56,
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

      <Layout className="flex-1 min-h-0 overflow-hidden">
        {inSystem && activeSystem ? (
          <Sider
            width={220}
            breakpoint="lg"
            collapsedWidth={0}
            className="console-sider border-r border-line! overflow-y-auto!"
            style={{
              background: token.colorBgContainer,
              height: '100%',
              position: 'sticky',
              top: 0,
              insetInlineStart: 0,
            }}
          >
            <div className="p-10px">
              <Typography.Link
                onClick={() => navigate(systemsPath())}
                className="inline-flex items-center gap-6px mb-10px text-13px"
              >
                <ArrowLeftOutlined /> 全部系统
              </Typography.Link>
              <div
                className="mb-10px p-10px rounded-8px"
                style={{
                  background: token.colorFillAlter,
                  border: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <div className="text-13px font-600 mb-4px">
                  {activeSystem.name}
                </div>
                <Typography.Text code copyable className="text-12px!">
                  {activeSystem.id}
                </Typography.Text>
                {activeSystem.baseUrl ? (
                  <div className="mt-4px text-12px text-muted break-all leading-18px">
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

        <Content className="console-main p-14px md:p-18px w-full min-w-0 flex-1 min-h-0 overflow-hidden flex flex-col">
          {children}
        </Content>
      </Layout>
    </Layout>
  );
}
