import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    base: './',
    plugins: [react(), tailwindcss()],
    define: {
      // 커밋 7자리 + 빌드 시각 (GitHub Actions 는 GITHUB_SHA 를 준다)
      __APP_BUILD__: JSON.stringify(
        `${(process.env.GITHUB_SHA || 'local').slice(0, 7)} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}Z`
      ),
    },
    resolve: {
      alias: {
        '@': path.resolve('.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio and Express middleware mode to prevent WebSocket errors.
      hmr: false,
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
