import type { ReactNode } from 'react';
import { App as AntApp, ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';

const fontFamily =
  '"IBM Plex Sans", "PingFang SC", "Microsoft YaHei", sans-serif';

export function AppThemeProvider({ children }: { children: ReactNode }) {
  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: theme.defaultAlgorithm,
        token: {
          colorPrimary: '#1f5fbf',
          colorInfo: '#1f5fbf',
          borderRadius: 8,
          fontFamily,
          fontSize: 14,
          colorBgLayout: '#eef3f8',
        },
        components: {
          Layout: {
            headerBg: 'rgba(247, 250, 252, 0.92)',
            headerHeight: 64,
            siderBg: '#f7fafc',
            bodyBg: '#eef3f8',
          },
          Menu: {
            itemBorderRadius: 8,
          },
          Card: {
            paddingLG: 20,
          },
          Typography: {
            // 避免中英混排时行高过紧导致字被裁切
          },
        },
      }}
    >
      <AntApp>{children}</AntApp>
    </ConfigProvider>
  );
}
