import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import UnoCSS from 'unocss/vite';

/** Console 开发服：8788，API 代理到 agent-server 8787 */
export default defineConfig({
  plugins: [react(), UnoCSS()],
  server: {
    port: 8788,
    proxy: {
      '/v1': 'http://127.0.0.1:8787',
      '/health': 'http://127.0.0.1:8787',
    },
  },
});
