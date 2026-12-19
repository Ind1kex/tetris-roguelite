import { defineConfig } from 'vitest/config';

// 逻辑画布尺寸固定，DPR 缩放由渲染层控制（C-01：高分屏不放大填充率）
export default defineConfig({
  base: './',
  server: { host: '127.0.0.1', port: 5173, strictPort: false },
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsInlineLimit: 4096,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Windows 下并行 worker 写临时 ssr 缓存偶发 EPERM，单进程串行稳定（99 项用例 <1s）
    fileParallelism: false,
  },
});
