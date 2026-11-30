import { defineConfig } from 'vite';
import path from 'node:path';

/**
 * 宿主嵌入产物：把 React / ReactDOM / protocol 打进包内，
 * Vue 等非 React 宿主无需再安装 react。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@pantomime/agent-protocol': path.resolve(
        __dirname,
        '../agent-protocol/src/index.ts',
      ),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      name: 'PantomimeAgentSdk',
      formats: ['es'],
      fileName: () => 'agent-sdk.js',
    },
    rollupOptions: {
      // 全部内联，不 external react（mermaid 运行时走 CDN，不打进包）
      external: [],
      output: {
        assetFileNames: (asset) =>
          asset.name?.endsWith('.css')
            ? 'agent-sdk.css'
            : 'assets/[name][extname]',
      },
    },
    cssCodeSplit: false,
    minify: 'esbuild',
    target: 'es2020',
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
});
