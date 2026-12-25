import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WEB_PORT ?? 5173),
    // Another port than the one asked for would be found by nobody.
    strictPort: true,
    proxy: {
      '^/api/': {
        // The default is that of the interface server, apps/api/src/serve.ts.
        target: `http://127.0.0.1:${process.env.PORT ?? '4100'}`,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
});
