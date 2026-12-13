import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev only: proxy the LUMA API namespace to the local Node server (port 3100)
// so the browser stays same-origin loopback. Production serving is server.js.
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3100',
    },
  },
});
