import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/** Where the site is published, for link previews. Vercel says so itself; elsewhere set PARIDHI_APP_URL for the build. */
const { PARIDHI_APP_URL, VERCEL_PROJECT_PRODUCTION_URL } = process.env;
const siteUrl = (PARIDHI_APP_URL || (VERCEL_PROJECT_PRODUCTION_URL ? `https://${VERCEL_PROJECT_PRODUCTION_URL}` : '')).replace(/\/+$/, '');

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    { name: 'site-url', transformIndexHtml: { order: 'pre', handler: (html) => html.replaceAll('"%SITE_URL%', `"${siteUrl}`) } }
  ],
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('../shared', import.meta.url))
    }
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true
      }
    }
  }
});
