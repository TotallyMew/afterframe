import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { offlineShell } from './offline-shell.ts';

const backend = new URL(process.env.AFTERFRAME_API_URL || 'http://localhost:4173');

const apiProxy: ProxyOptions = {
  target: backend.origin,
  changeOrigin: true,
  configure(proxy) {
    proxy.on('proxyReq', (outgoing, incoming) => {
      // The API checks Origin against Host on writes.
      if (incoming.headers.origin === `http://${incoming.headers.host}`) {
        outgoing.setHeader('origin', backend.origin);
      }
    });
  },
};

const proxy = {
  '/api/': apiProxy,
  '/art/': apiProxy,
  '/stream/': apiProxy,
  '/comic-cover/': apiProxy,
  '/comic-page/': apiProxy,
};

export default defineConfig({
  plugins: [react(), offlineShell()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react-vendor', test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 20 },
            { name: 'ui-vendor', test: /node_modules[\\/](?:@base-ui|@floating-ui|tabbable)[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
  server: { host: 'localhost', port: 5174, strictPort: true, proxy },
  preview: { host: 'localhost', port: 4175, strictPort: true, proxy },
});
