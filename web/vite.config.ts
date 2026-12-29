import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies /api (REST + SSE) to the Express backend on port 4000.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4000', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
