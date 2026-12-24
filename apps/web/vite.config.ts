import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Dev: the API runs on :8080 (npm run dev:server) and Vite on :5173.
// Start the server with GITVAULT_ALLOWED_HOSTS=localhost:8080,127.0.0.1:8080,localhost:5173 so the proxied
// requests pass the Host/Origin checks. The proxy keeps the browser's Host header (changeOrigin: false).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:8080', changeOrigin: false } },
  },
  build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 800 },
});
