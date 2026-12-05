import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        useCredentials: true,
        includeAssets: [
          'students-icon.svg',
          'students-apple-touch-icon.png',
          'students-192x192.png',
          'students-512x512.png',
          'students-maskable-512x512.png',
          'students-admin-icon.svg',
          'students-admin-apple-touch-icon.png',
          'students-admin-192x192.png',
          'students-admin-512x512.png',
          'students-admin-maskable-512x512.png',
          'push-sw.js',
        ],
        manifest: {
          id: '/',
          name: 'HANY STUDENTS MANAGER',
          short_name: 'HANY STUDENTS',
          description: 'إدارة الطلاب والمجموعات والحضور والاشتراكات والدرجات وجدول الحصص.',
          theme_color: '#1E3A5F',
          background_color: '#0F203A',
          display: 'standalone',
          orientation: 'portrait',
          dir: 'rtl',
          lang: 'ar',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/students-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/students-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/students-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          cleanupOutdatedCaches: true,
          importScripts: ['/push-sw.js'],
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          globIgnores: ['**/assets/aistudio/**', '**/*.zip'],
          navigateFallback: null,
          maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        },
        devOptions: {
          enabled: true,
          type: 'module',
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
