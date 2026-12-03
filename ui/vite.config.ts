import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = process.env.CONSOLE_API_PORT || '4173';
const usePolling =
  process.env.CHOKIDAR_USEPOLLING === '1' || process.env.CHOKIDAR_USEPOLLING === 'true';

export default defineConfig({
  plugins: [react()],
  server: {
    ...(usePolling ? { watch: { usePolling: true } } : {}),
    proxy: {
      '/api': `http://127.0.0.1:${api}`,
    },
  },
});
