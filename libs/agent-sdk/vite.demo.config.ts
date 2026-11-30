import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

/** SDK 本地演示页：模拟宿主页面 + 挂载助手 */
export default defineConfig({
  plugins: [react()],
  root: path.resolve(__dirname, 'fixtures'),
  resolve: {
    alias: {
      '@pantomime/agent-sdk': path.resolve(__dirname, 'src/index.ts'),
      '@pantomime/agent-protocol': path.resolve(
        __dirname,
        '../agent-protocol/src/index.ts',
      ),
    },
  },
  server: {
    port: 8790,
    proxy: {
      '/v1': 'http://127.0.0.1:8787',
      '/health': 'http://127.0.0.1:8787',
    },
  },
});
