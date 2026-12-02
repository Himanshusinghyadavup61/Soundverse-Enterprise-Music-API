import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiTarget = process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/auth': apiTarget,
      '/dashboard-api': apiTarget,
      '/v1': apiTarget,
      '/admin': apiTarget,
      '/docs': apiTarget,
      '/openapi.json': apiTarget,
      '/openapi.yaml': apiTarget,
      '/health': apiTarget,
    },
  },
  preview: {
    port: 5173,
    proxy: {
      '/auth': apiTarget,
      '/dashboard-api': apiTarget,
      '/v1': apiTarget,
      '/admin': apiTarget,
      '/docs': apiTarget,
      '/openapi.json': apiTarget,
      '/openapi.yaml': apiTarget,
      '/health': apiTarget,
    },
  },
});
