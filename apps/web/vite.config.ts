import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the UI talks to the API through this proxy (same origin, no CORS needed).
// In production set VITE_API_URL to the deployed backend (e.g. https://buildflow-api.onrender.com).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: process.env.API_PROXY_TARGET ?? 'http://localhost:8787', changeOrigin: true },
    },
  },
});
