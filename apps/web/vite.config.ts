import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const target = 'http://127.0.0.1:3000';

export default defineConfig({
  base: '/ui/',
  plugins: [react()],
  server: {
    proxy: { '/healthz': target, '/api': target, '/authorize': target },
  },
});
