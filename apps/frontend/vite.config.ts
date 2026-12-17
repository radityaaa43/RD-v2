import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The frontend calls only relative /v1 URLs; in development they go to this Organization's own backend.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/v1': process.env.BACKEND_URL ?? 'http://localhost:3000' } },
});
