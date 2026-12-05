import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import * as webpush from 'web-push';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(__dirname, 'data');
const STORE_PATH = path.resolve(DATA_DIR, 'license_store.json');
const PUSH_STORE_PATH = path.resolve(DATA_DIR, 'push_store.json');
const DIST_DIR = path.resolve(__dirname, 'dist');

const HAS_INSTALLMENTS_MODULE = fs.existsSync(
  path.resolve(__dirname, 'src/components/installments/InstallmentLedgerApp.tsx')
);
const IS_STUDENTS_ONLY_DEPLOYMENT =
  process.env.APP_PORTAL === 'students' || !HAS_INSTALLMENTS_MODULE;

// Ephemeral in-memory fallback for session token signing (kept out of .env.example)
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function getSessionSecret(): string {
  return process.env.LICENSE_SIGNING_SECRET?.trim() || EPHEMERAL_SESSION_SECRET;
}

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function zipCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = ZIP_CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries: Array<{ path: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.path.replace(/\\/g, '/'), 'utf8');
    const crc = zipCrc32(entry.data);
    const compressed = zlib.deflateRawSync(entry.data, { level: 6 });
    const useDeflate = compressed.length < entry.data.length;
    const payload = useDeflate ? compressed : entry.data;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    localParts.push(localHeader, payload);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBytes.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + payload.length;
  }

  let centralSize = 0;
  for (const part of centralParts) {
    centralSize += part.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function collectCleanProjectZipEntries(rootDir: string): Array<{ path: string; data: Buffer }> {
  const entries: Array<{ path: string; data: Buffer }> = [];
  const excludedDirs = new Set([
    'node_modules',
    'data',
    '.git',
    '.aistudio',
    'dev-dist',
    'aistudio',
  ]);
  const excludedFiles = new Set(['.env', '.env.local', '.env.production']);

  const walk = (absDir: string, relDir: string) => {
    const items = fs.readdirSync(absDir, { withFileTypes: true });
    for (const item of items) {
      const absPath = path.join(absDir, item.name);
      const relPath = relDir ? `${relDir}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (excludedDirs.has(item.name)) continue;
        if (relPath === 'public/assets/aistudio' || relPath === 'dist/assets/aistudio') continue;
        walk(absPath, relPath);
      } else if (item.isFile()) {
        if (excludedFiles.has(item.name)) continue;
        if (item.name.endsWith('.zip')) continue;
        entries.push({
          path: `daftar-aqsati/${relPath}`,
          data: fs.readFileSync(absPath),
        });
      }
    }
  };

  walk(rootDir, '');
  return entries;
}

function collectStandaloneStudentsZipEntries(
  rootDir: string
): Array<{ path: string; data: Buffer }> {
  const entries: Array<{ path: string; data: Buffer }> = [];
  const excludedDirs = new Set([
    'node_modules',
    'data',
    'dist',
    '.git',
    '.aistudio',
    'dev-dist',
    'aistudio',
  ]);
  const excludedFiles = new Set([
    '.env',
    '.env.local',
    '.env.production',
    'package.json',
    'index.html',
    'vite.config.ts',
    'metadata.json',
    '.env.example',
    'README.md',
  ]);
  const excludedRelPaths = new Set([
    'src/App.tsx',
    'src/types/installments.ts',
    'src/utils/installmentHelpers.ts',
    'src/utils/installmentStorage.ts',
    'public/apple-touch-icon.png',
    'public/icon.svg',
    'public/pwa-192x192.png',
    'public/pwa-512x512.png',
    'public/pwa-maskable-512x512.png',
    'public/push-sw.js',
  ]);

  const walk = (absDir: string, relDir: string) => {
    const items = fs.readdirSync(absDir, { withFileTypes: true });
    for (const item of items) {
      const absPath = path.join(absDir, item.name);
      const relPath = relDir ? `${relDir}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (excludedDirs.has(item.name)) continue;
        if (
          relPath === 'public/assets/aistudio' ||
          relPath === 'dist/assets/aistudio' ||
          relPath === 'src/components/installments'
        ) {
          continue;
        }
        walk(absPath, relPath);
      } else if (item.isFile()) {
        if (!relDir && excludedFiles.has(item.name)) continue;
        if (excludedRelPaths.has(relPath)) continue;
        if (item.name.endsWith('.zip')) continue;
        entries.push({
          path: `hany-students-manager/${relPath}`,
          data: fs.readFileSync(absPath),
        });
      }
    }
  };

  walk(rootDir, '');

  // Synthesize standalone package.json
  let pkgJson: Record<string, unknown> = {
    name: 'hany-students-manager',
    private: true,
    version: '1.0.0',
    type: 'module',
  };
  try {
    const origPkg = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')
    ) as Record<string, unknown>;
    pkgJson = {
      ...origPkg,
      name: 'hany-students-manager',
    };
  } catch {
    // Fallback above
  }
  entries.push({
    path: 'hany-students-manager/package.json',
    data: Buffer.from(JSON.stringify(pkgJson, null, 2) + '\n', 'utf8'),
  });

  // Synthesize standalone metadata.json
  entries.push({
    path: 'hany-students-manager/metadata.json',
    data: Buffer.from(
      JSON.stringify(
        {
          name: 'HANY STUDENTS MANAGER',
          description:
            'إدارة الطلاب والمجموعات والحضور والاشتراكات والدرجات وجدول الحصص مع تطبيق الإدارة والتحكم بالتراخيص.',
          requestFramePermissions: [],
          majorCapabilities: ['MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API'],
        },
        null,
        2
      ) + '\n',
      'utf8'
    ),
  });

  // Synthesize standalone .env.example
  entries.push({
    path: 'hany-students-manager/.env.example',
    data: Buffer.from(
      [
        'PORT=3000',
        'APP_PORTAL=students',
        'ADMIN_PASSCODE=',
        'LICENSE_SIGNING_SECRET=',
        'ADMIN_PORTAL_PATH=/owner-desk-9482',
        'APP_URL=',
        '',
      ].join('\n'),
      'utf8'
    ),
  });

  // Synthesize standalone index.html
  entries.push({
    path: 'hany-students-manager/index.html',
    data: Buffer.from(
      `<!doctype html>
<html lang="ar" dir="rtl">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="theme-color" content="#1B3358" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="default" />
    <meta name="apple-mobile-web-app-title" content="HANY STUDENTS MANAGER" />
    <link rel="apple-touch-icon" href="/students-apple-touch-icon.png" />
    <link rel="icon" type="image/svg+xml" href="/students-icon.svg" />
    <link rel="icon" type="image/png" sizes="192x192" href="/students-192x192.png" />
    <title>HANY STUDENTS MANAGER</title>
    <meta name="description" content="إدارة الطلاب والمجموعات والحضور والاشتراكات والدرجات وجدول الحصص." />
    <meta property="og:title" content="HANY STUDENTS MANAGER" />
    <meta property="og:description" content="إدارة الطلاب والمجموعات والحضور والاشتراكات والدرجات وجدول الحصص." />
    <meta property="og:type" content="website" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap"
      rel="stylesheet"
    />
  </head>
  <body class="bg-[#F4F6FA] text-slate-900 antialiased selection:bg-[#1E3A5F] selection:text-white dark:bg-[#090D16] dark:text-slate-100">
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
      'utf8'
    ),
  });

  // Synthesize standalone vite.config.ts
  entries.push({
    path: 'hany-students-manager/vite.config.ts',
    data: Buffer.from(
      `import tailwindcss from '@tailwindcss/vite';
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
`,
      'utf8'
    ),
  });

  // Synthesize standalone public/push-sw.js
  entries.push({
    path: 'hany-students-manager/public/push-sw.js',
    data: Buffer.from(
      `self.addEventListener('push', (event) => {
  let payload = {
    title: 'تنبيه مواعيد الطلاب — HANY STUDENTS MANAGER',
    body: 'يوجد طلاب لديهم اشتراك منتهي أو حصة قريبة.',
    url: '/?tab=home',
    tag: 'students-due-reminder',
    icon: '/students-192x192.png',
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: parsed.title || payload.title,
          body: parsed.body || payload.body,
          url: parsed.url || payload.url,
          tag: parsed.tag || payload.tag,
          icon: parsed.icon || payload.icon,
        };
      }
    } catch {
      try {
        const text = event.data.text();
        if (text) payload.body = text;
      } catch {}
    }
  }
  const showPromise = self.registration.showNotification(payload.title, {
    body: payload.body,
    icon: payload.icon,
    badge: payload.icon,
    dir: 'rtl',
    lang: 'ar',
    tag: payload.tag,
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [400, 140, 400, 140, 500],
    data: { url: payload.url },
  });
  const notifyClientsPromise = self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((clientList) => {
      for (const client of clientList) {
        client.postMessage({ type: 'AQSATI_PUSH_RECEIVED', payload });
      }
    });
  event.waitUntil(Promise.all([showPromise, notifyClientsPromise]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification && event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            client.postMessage({ type: 'AQSATI_OPEN_REMINDERS', url: targetUrl });
            return client.focus();
          }
        }
        if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
        return undefined;
      })
  );
});
`,
      'utf8'
    ),
  });

  // Synthesize standalone src/App.tsx (Students + Admin only)
  entries.push({
    path: 'hany-students-manager/src/App.tsx',
    data: Buffer.from(
      `import { Suspense, lazy, useEffect, useState } from 'react';
import { BiometricLockScreen } from './components/security/BiometricLockScreen';
import { LicenseGateScreen } from './components/security/LicenseGateScreen';
import { StudentsManagerApp } from './components/students/StudentsManagerApp';
import {
  AppLockConfig,
  loadAppLockConfig,
  saveAppLockConfig,
} from './utils/biometricLock';
import {
  clearStoredLicense,
  loadStoredLicense,
  StoredClientLicense,
  verifyLicenseOnServer,
} from './utils/licenseClient';

const LazyAdminLicenseApp = lazy(() =>
  import('./components/admin/AdminLicenseApp').then((mod) => ({
    default: mod.AdminLicenseApp,
  }))
);

type AppMode = 'students' | 'admin';

function detectInitialPortal(): AppMode {
  if (typeof document !== 'undefined') {
    const metaPortal = document
      .querySelector('meta[name="app-portal"]')
      ?.getAttribute('content');
    if (metaPortal === 'owner' || metaPortal === 'owner-students') {
      return 'admin';
    }
  }
  if (typeof window !== 'undefined') {
    const p = window.location.pathname;
    if (p.startsWith('/owner') || p.startsWith('/students-owner')) {
      return 'admin';
    }
  }
  return 'students';
}

export default function App() {
  const [appMode, setAppMode] = useState<AppMode>(() => detectInitialPortal());
  const [license, setLicense] = useState<StoredClientLicense | null>(() =>
    loadStoredLicense('students')
  );
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [lockConfig, setLockConfig] = useState<AppLockConfig>(() =>
    loadAppLockConfig('students')
  );
  const [unlocked, setUnlocked] = useState<boolean>(
    () => !loadAppLockConfig('students').enabled
  );

  useEffect(() => {
    if (appMode === 'admin') return;
    const stored = loadStoredLicense('students');
    setLicense(stored);
    if (!stored) return;
    let active = true;
    void verifyLicenseOnServer(stored, 'students').then((res) => {
      if (!active) return;
      if (res.status === 'revoked') {
        setLicense(null);
        setNotice(res.reasonMessage);
      } else if (res.license) {
        setLicense(res.license);
        setNotice(undefined);
      }
    });
    return () => {
      active = false;
    };
  }, [appMode]);

  if (appMode === 'admin') {
    return (
      <Suspense
        fallback={
          <div className="flex min-h-screen items-center justify-center bg-[#F4F6FA] text-sm text-slate-600 dark:bg-[#090D16] dark:text-slate-300">
            جاري التحميل...
          </div>
        }
      >
        <LazyAdminLicenseApp
          focusApp="students"
          onOpenClientApp={() => {
            setNotice(undefined);
            setLicense(loadStoredLicense('students'));
            if (typeof window !== 'undefined' && window.location.pathname !== '/') {
              window.history.pushState(null, '', '/');
            }
            setAppMode('students');
          }}
          onOpenStudentsApp={() => {
            setNotice(undefined);
            setLicense(loadStoredLicense('students'));
            if (typeof window !== 'undefined' && window.location.pathname !== '/') {
              window.history.pushState(null, '', '/');
            }
            setAppMode('students');
          }}
        />
      </Suspense>
    );
  }

  if (!license) {
    return (
      <LicenseGateScreen
        appScope="students"
        initialNotice={notice}
        onActivated={(lic) => {
          setLicense(lic);
          setNotice(undefined);
        }}
        onSecretAdminTrigger={() => setAppMode('admin')}
      />
    );
  }

  if (lockConfig.enabled && !unlocked) {
    return (
      <BiometricLockScreen
        config={lockConfig}
        appTitle="HANY STUDENTS MANAGER"
        customerName={license.customerName}
        licenseCode={license.code}
        onUnlock={() => setUnlocked(true)}
        onResetLock={() => {
          const cleared: AppLockConfig = { enabled: false, biometricEnabled: false };
          saveAppLockConfig(cleared, 'students');
          setLockConfig(cleared);
          setUnlocked(true);
        }}
      />
    );
  }

  return (
    <StudentsManagerApp
      licenseInfo={license}
      lockConfig={lockConfig}
      onChangeLockConfig={(next) => {
        setLockConfig(next);
        if (!next.enabled) setUnlocked(true);
      }}
      onLockNow={() => setUnlocked(false)}
      onDeactivateLicense={() => {
        clearStoredLicense('students');
        setLicense(null);
        setNotice(undefined);
      }}
      onSecretAdminTrigger={() => setAppMode('admin')}
    />
  );
}
`,
      'utf8'
    ),
  });

  // Synthesize README.md
  entries.push({
    path: 'hany-students-manager/README.md',
    data: Buffer.from(
      `# HANY STUDENTS MANAGER (نسخة منفصلة مستقلة)

برنامج متكامل لإدارة الطلاب والمجموعات، جدول الحصص مع تنبيهات قبل الموعد، كشف الحضور الجماعي، درجات الامتحانات وتقارير PDF، وحسابات المدفوعات، بالإضافة إلى لوحة الإدارة وإصدار التراخيص.

## خطوات التشغيل:
\`\`\`bash
npm install
npm run build
npm start
\`\`\`

- رابط البرنامج للعملاء: \`/\`
- رابط لوحة الإدارة: \`/owner-desk-9482\` (أو بالضغط 20 مرة على اسم التطبيق في الأعلى)
`,
      'utf8'
    ),
  });

  return entries;
}

interface BoundDeviceRecord {
  deviceId: string;
  label: string;
  activatedAt: string;
  lastSeenAt: string;
}

interface LicenseRecord {
  id: string;
  code: string;
  customerName: string;
  phone: string;
  appScope?: 'installments' | 'students' | 'all';
  status: 'active' | 'suspended';
  durationDays: number | null; // null = lifetime
  expiresAt: string | null; // ISO string set when first activated (or from creation if fixed)
  maxDevices: number;
  boundDevices: BoundDeviceRecord[];
  notes: string;
  createdAt: string;
  updatedAt: string;
}

interface AdminBiometricRecord {
  id: string;
  credentialId: string;
  publicKeySpki: string;
  alg: number;
  label: string;
  createdAt: string;
}

interface LicenseStore {
  adminHash: string | null;
  adminSalt: string | null;
  recoveryHash: string | null;
  recoverySalt: string | null;
  quickPinHash: string | null;
  quickPinSalt: string | null;
  tokenVersion: number;
  adminBiometrics: AdminBiometricRecord[];
  licenses: LicenseRecord[];
}

function ensureStoreFile(): LicenseStore {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    const initial: LicenseStore = {
      adminHash: null,
      adminSalt: null,
      recoveryHash: null,
      recoverySalt: null,
      quickPinHash: null,
      quickPinSalt: null,
      tokenVersion: 1,
      adminBiometrics: [],
      licenses: [],
    };
    fs.writeFileSync(STORE_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LicenseStore>;
    return {
      adminHash: typeof parsed.adminHash === 'string' ? parsed.adminHash : null,
      adminSalt: typeof parsed.adminSalt === 'string' ? parsed.adminSalt : null,
      recoveryHash:
        typeof parsed.recoveryHash === 'string' ? parsed.recoveryHash : null,
      recoverySalt:
        typeof parsed.recoverySalt === 'string' ? parsed.recoverySalt : null,
      quickPinHash:
        typeof parsed.quickPinHash === 'string' ? parsed.quickPinHash : null,
      quickPinSalt:
        typeof parsed.quickPinSalt === 'string' ? parsed.quickPinSalt : null,
      tokenVersion:
        typeof parsed.tokenVersion === 'number' && parsed.tokenVersion >= 1
          ? parsed.tokenVersion
          : 1,
      adminBiometrics: Array.isArray(parsed.adminBiometrics)
        ? parsed.adminBiometrics
        : [],
      licenses: Array.isArray(parsed.licenses) ? parsed.licenses : [],
    };
  } catch {
    return {
      adminHash: null,
      adminSalt: null,
      recoveryHash: null,
      recoverySalt: null,
      quickPinHash: null,
      quickPinSalt: null,
      tokenVersion: 1,
      adminBiometrics: [],
      licenses: [],
    };
  }
}

function writeStoreFile(store: LicenseStore): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpPath = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function hashPasswordScrypt(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function verifyAdminPassword(password: string, store: LicenseStore): boolean {
  if (store.adminHash && store.adminSalt) {
    const derivedHex = hashPasswordScrypt(password, store.adminSalt);
    const derivedBuf = Buffer.from(derivedHex, 'hex');
    const storedBuf = Buffer.from(store.adminHash, 'hex');
    if (derivedBuf.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, storedBuf);
  }
  const envPass = process.env.ADMIN_PASSCODE?.trim();
  if (envPass) {
    return safeEqualStrings(password, envPass);
  }
  return false;
}

function signToken(payloadObj: Record<string, unknown>): string {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString(
    'base64url'
  );
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyToken(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as Record<string, unknown>;
    if (
      typeof parsed.exp === 'number' &&
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function normalizeLicenseCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

function generateLicenseCode(
  appScope: 'installments' | 'students' | 'all' = 'all'
): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const randomChunk = (len: number) => {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  };
  const prefix =
    IS_STUDENTS_ONLY_DEPLOYMENT || appScope === 'students' ? 'STD' : 'AQSAT';
  return `${prefix}-${randomChunk(4)}-${randomChunk(4)}`;
}

function isLicenseExpired(license: LicenseRecord): boolean {
  if (!license.expiresAt) return false;
  const ms = Date.parse(license.expiresAt);
  if (!Number.isFinite(ms)) return false;
  return Date.now() > ms;
}

function addDaysFromNowISO(days: number): string {
  const dt = new Date();
  dt.setDate(dt.getDate() + days);
  return dt.toISOString();
}

function getAdminPortalPath(): string {
  const custom = process.env.ADMIN_PORTAL_PATH?.trim();
  if (custom) {
    const withLeading = custom.startsWith('/') ? custom : `/${custom}`;
    return withLeading.replace(/\/+$/, '') || '/owner-desk-9482';
  }
  return '/owner-desk-9482';
}

// Simple in-memory rate limiter for admin login attempts
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

function checkLoginRateLimit(clientKey: string): {
  allowed: boolean;
  retryAfterSec?: number;
} {
  const now = Date.now();
  const entry = loginAttempts.get(clientKey);
  if (!entry || now > entry.resetAt) {
    return { allowed: true };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((entry.resetAt - now) / 1000),
    };
  }
  return { allowed: true };
}

function recordFailedLoginAttempt(clientKey: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(clientKey);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(clientKey, { count: 1, resetAt: now + LOCKOUT_MS });
  } else {
    entry.count += 1;
    loginAttempts.set(clientKey, entry);
  }
}

function clearLoginAttempts(clientKey: string): void {
  loginAttempts.delete(clientKey);
}

function requireAdminAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: 'يجب تسجيل الدخول لتطبيق الإدارة أولاً' });
    return;
  }
  const payload = verifyToken(match[1]);
  const store = ensureStoreFile();
  const payloadVersion =
    typeof payload?.v === 'number' ? payload.v : 1;
  if (!payload || payload.role !== 'admin' || payloadVersion !== store.tokenVersion) {
    res.status(401).json({ error: 'انتهت جلسة الإدارة، أعد تسجيل الدخول' });
    return;
  }
  next();
}

// Single-use short-lived WebAuthn challenges (5 min TTL)
const biometricChallenges = new Map<
  string,
  { challenge: string; purpose: 'register' | 'login'; exp: number }
>();

function issueBiometricChallenge(purpose: 'register' | 'login'): {
  challengeId: string;
  challenge: string;
} {
  const now = Date.now();
  for (const [k, v] of biometricChallenges.entries()) {
    if (now > v.exp) biometricChallenges.delete(k);
  }
  const challengeId = crypto.randomBytes(16).toString('hex');
  const challenge = crypto.randomBytes(32).toString('base64url');
  biometricChallenges.set(challengeId, {
    challenge,
    purpose,
    exp: now + 5 * 60 * 1000,
  });
  return { challengeId, challenge };
}

function consumeBiometricChallenge(
  challengeId: string,
  expectedPurpose: 'register' | 'login'
): string | null {
  const entry = biometricChallenges.get(challengeId);
  if (!entry) return null;
  biometricChallenges.delete(challengeId);
  if (Date.now() > entry.exp || entry.purpose !== expectedPurpose) {
    return null;
  }
  return entry.challenge;
}

function verifyRecoverySecret(candidate: string, store: LicenseStore): boolean {
  const envPass = process.env.ADMIN_PASSCODE?.trim();
  if (envPass && safeEqualStrings(candidate, envPass)) {
    return true;
  }
  if (store.recoveryHash && store.recoverySalt) {
    const normalized = candidate.trim().toUpperCase();
    const derivedHex = hashPasswordScrypt(normalized, store.recoverySalt);
    const derivedBuf = Buffer.from(derivedHex, 'hex');
    const storedBuf = Buffer.from(store.recoveryHash, 'hex');
    if (
      derivedBuf.length === storedBuf.length &&
      crypto.timingSafeEqual(derivedBuf, storedBuf)
    ) {
      return true;
    }
  }
  return false;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  // --- Admin Auth & Setup Routes ---
  app.get('/api/admin/status', (_req, res) => {
    const store = ensureStoreFile();
    const envConfigured = Boolean(process.env.ADMIN_PASSCODE?.trim());
    const hasClaimedPassword = Boolean(store.adminHash && store.adminSalt);
    const rawAppUrl = process.env.APP_URL?.trim() || '';
    const publicShareUrl =
      rawAppUrl &&
      rawAppUrl !== 'MY_APP_URL' &&
      /^https?:\/\//i.test(rawAppUrl) &&
      !rawAppUrl.includes('ais-dev-')
        ? rawAppUrl.replace(/\/+$/, '')
        : null;
    res.json({
      needsInitialSetup: !envConfigured && !hasClaimedPassword,
      envControlled: envConfigured && !hasClaimedPassword,
      biometricEnabled: store.adminBiometrics.length > 0,
      quickPinEnabled: Boolean(store.quickPinHash && store.quickPinSalt),
      hasEnvRecovery: envConfigured,
      hasCustomRecoveryCode: Boolean(store.recoveryHash && store.recoverySalt),
      publicShareUrl,
      studentsOnlyMode: IS_STUDENTS_ONLY_DEPLOYMENT,
    });
  });

  app.post('/api/admin/setup', (req, res) => {
    const store = ensureStoreFile();
    const envConfigured = Boolean(process.env.ADMIN_PASSCODE?.trim());
    if (envConfigured || (store.adminHash && store.adminSalt)) {
      res.status(403).json({
        error: 'تم تعيين كلمة مرور الإدارة مسبقاً',
      });
      return;
    }

    const password =
      typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (password.length < 4 || password.length > 64) {
      res.status(400).json({
        error: 'كلمة المرور يجب أن تكون من 4 إلى 64 حرفاً أو رقماً',
      });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(password, salt);
    store.adminSalt = salt;
    store.adminHash = hash;
    store.tokenVersion = store.tokenVersion || 1;
    writeStoreFile(store);

    const token = signToken({
      role: 'admin',
      v: store.tokenVersion,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true, token });
  });

  app.post('/api/admin/login', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح بها، حاول بعد ${Math.ceil((rate.retryAfterSec || 60) / 60)} دقيقة`,
      });
      return;
    }

    const store = ensureStoreFile();
    const envConfigured = Boolean(process.env.ADMIN_PASSCODE?.trim());
    const hasClaimedPassword = Boolean(store.adminHash && store.adminSalt);

    if (!envConfigured && !hasClaimedPassword) {
      res.status(400).json({
        error: 'يرجى تعيين كلمة مرور الإدارة أولاً',
        needsInitialSetup: true,
      });
      return;
    }

    const password =
      typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (!password || !verifyAdminPassword(password, store)) {
      recordFailedLoginAttempt(clientIp);
      res.status(401).json({ error: 'كلمة مرور الإدارة غير صحيحة' });
      return;
    }

    clearLoginAttempts(clientIp);
    const token = signToken({
      role: 'admin',
      v: store.tokenVersion || 1,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true, token });
  });

  app.post('/api/admin/change-password', requireAdminAuth, (req, res) => {
    const currentPassword =
      typeof req.body?.currentPassword === 'string'
        ? req.body.currentPassword.trim()
        : '';
    const newPassword =
      typeof req.body?.newPassword === 'string'
        ? req.body.newPassword.trim()
        : '';

    const store = ensureStoreFile();
    if (!currentPassword || !verifyAdminPassword(currentPassword, store)) {
      res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة' });
      return;
    }

    if (newPassword.length < 4 || newPassword.length > 64) {
      res.status(400).json({
        error: 'كلمة المرور الجديدة يجب أن تكون من 4 إلى 64 حرفاً أو رقماً',
      });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(newPassword, salt);
    store.adminSalt = salt;
    store.adminHash = hash;
    store.tokenVersion = (store.tokenVersion || 1) + 1;
    writeStoreFile(store);

    const token = signToken({
      role: 'admin',
      v: store.tokenVersion,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true, token });
  });

  app.post('/api/admin/recover-password', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح بها، حاول بعد ${Math.ceil((rate.retryAfterSec || 60) / 60)} دقيقة`,
      });
      return;
    }

    const recoveryKey =
      typeof req.body?.recoveryKey === 'string'
        ? req.body.recoveryKey.trim()
        : '';
    const newPassword =
      typeof req.body?.newPassword === 'string'
        ? req.body.newPassword.trim()
        : '';

    const store = ensureStoreFile();
    if (!recoveryKey || !verifyRecoverySecret(recoveryKey, store)) {
      recordFailedLoginAttempt(clientIp);
      res.status(401).json({
        error: 'كود الاسترداد غير صحيح. تأكد من ADMIN_PASSCODE في Secrets أو كود الطوارئ.',
      });
      return;
    }

    if (newPassword.length < 4 || newPassword.length > 64) {
      res.status(400).json({
        error: 'كلمة المرور الجديدة يجب أن تكون من 4 إلى 64 حرفاً أو رقماً',
      });
      return;
    }

    clearLoginAttempts(clientIp);
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(newPassword, salt);
    store.adminSalt = salt;
    store.adminHash = hash;
    store.tokenVersion = (store.tokenVersion || 1) + 1;
    writeStoreFile(store);

    const token = signToken({
      role: 'admin',
      v: store.tokenVersion,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true, token });
  });

  app.post('/api/admin/recovery-code', requireAdminAuth, (_req, res) => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const chunk = (len: number) => {
      const b = crypto.randomBytes(len);
      let s = '';
      for (let i = 0; i < len; i++) s += alphabet[b[i] % alphabet.length];
      return s;
    };
    const recoveryCode = `REC-${chunk(4)}-${chunk(4)}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(recoveryCode, salt);
    const store = ensureStoreFile();
    store.recoverySalt = salt;
    store.recoveryHash = hash;
    writeStoreFile(store);
    res.json({ ok: true, recoveryCode });
  });

  function decodeCborValue(
    buf: Buffer,
    offset: number
  ): { value: unknown; nextOffset: number } {
    if (offset >= buf.length) throw new Error('CBOR EOF');
    const initial = buf[offset];
    const major = initial >> 5;
    const addInfo = initial & 0x1f;
    let pos = offset + 1;

    const readLen = (ai: number): number => {
      if (ai < 24) return ai;
      if (ai === 24) {
        const v = buf.readUInt8(pos);
        pos += 1;
        return v;
      }
      if (ai === 25) {
        const v = buf.readUInt16BE(pos);
        pos += 2;
        return v;
      }
      if (ai === 26) {
        const v = buf.readUInt32BE(pos);
        pos += 4;
        return v;
      }
      throw new Error('Unsupported CBOR length');
    };

    if (major === 0) {
      return { value: readLen(addInfo), nextOffset: pos };
    }
    if (major === 1) {
      return { value: -1 - readLen(addInfo), nextOffset: pos };
    }
    if (major === 2) {
      const len = readLen(addInfo);
      const slice = buf.subarray(pos, pos + len);
      return { value: slice, nextOffset: pos + len };
    }
    if (major === 3) {
      const len = readLen(addInfo);
      const str = buf.subarray(pos, pos + len).toString('utf8');
      return { value: str, nextOffset: pos + len };
    }
    if (major === 4) {
      const count = readLen(addInfo);
      const arr: unknown[] = [];
      let cur = pos;
      for (let i = 0; i < count; i++) {
        const res = decodeCborValue(buf, cur);
        arr.push(res.value);
        cur = res.nextOffset;
      }
      return { value: arr, nextOffset: cur };
    }
    if (major === 5) {
      const count = readLen(addInfo);
      const map = new Map<unknown, unknown>();
      let cur = pos;
      for (let i = 0; i < count; i++) {
        const k = decodeCborValue(buf, cur);
        const v = decodeCborValue(buf, k.nextOffset);
        map.set(k.value, v.value);
        cur = v.nextOffset;
      }
      return { value: map, nextOffset: cur };
    }
    if (major === 6) {
      readLen(addInfo);
      return decodeCborValue(buf, pos);
    }
    if (major === 7) {
      if (addInfo === 20) return { value: false, nextOffset: pos };
      if (addInfo === 21) return { value: true, nextOffset: pos };
      if (addInfo === 22) return { value: null, nextOffset: pos };
      return { value: undefined, nextOffset: pos };
    }
    throw new Error('Unsupported CBOR major');
  }

  function extractSpkiFromAttestationObject(
    attestationObjectB64: string
  ): { spkiB64: string; alg: number } | null {
    try {
      const attBuf = Buffer.from(attestationObjectB64, 'base64url');
      const decoded = decodeCborValue(attBuf, 0).value;
      if (!(decoded instanceof Map)) return null;
      const authData = decoded.get('authData');
      if (!Buffer.isBuffer(authData) || authData.length < 55) return null;
      const flags = authData[32];
      if ((flags & 0x40) === 0) return null; // AT flag missing
      const credIdLen = authData.readUInt16BE(53);
      const coseOffset = 55 + credIdLen;
      if (coseOffset >= authData.length) return null;
      const cose = decodeCborValue(authData, coseOffset).value;
      if (!(cose instanceof Map)) return null;

      const kty = cose.get(1);
      const alg = typeof cose.get(3) === 'number' ? (cose.get(3) as number) : -7;

      let keyObj: crypto.KeyObject | null = null;
      if (kty === 2) {
        const crvNum = cose.get(-1);
        const crv =
          crvNum === 1 ? 'P-256' : crvNum === 2 ? 'P-384' : crvNum === 3 ? 'P-521' : null;
        const x = cose.get(-2);
        const y = cose.get(-3);
        if (!crv || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) return null;
        keyObj = crypto.createPublicKey({
          key: {
            kty: 'EC',
            crv,
            x: x.toString('base64url'),
            y: y.toString('base64url'),
          },
          format: 'jwk',
        });
      } else if (kty === 3) {
        const n = cose.get(-1);
        const e = cose.get(-2);
        if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) return null;
        keyObj = crypto.createPublicKey({
          key: {
            kty: 'RSA',
            n: n.toString('base64url'),
            e: e.toString('base64url'),
          },
          format: 'jwk',
        });
      } else if (kty === 1) {
        const crvNum = cose.get(-1);
        const x = cose.get(-2);
        if (crvNum !== 6 || !Buffer.isBuffer(x)) return null;
        keyObj = crypto.createPublicKey({
          key: {
            kty: 'OKP',
            crv: 'Ed25519',
            x: x.toString('base64url'),
          },
          format: 'jwk',
        });
      }

      if (!keyObj) return null;
      const spkiDer = keyObj.export({ type: 'spki', format: 'der' });
      return {
        spkiB64: Buffer.from(spkiDer).toString('base64url'),
        alg,
      };
    } catch {
      return null;
    }
  }

  function getDigestAlgForCose(alg: number): string | null {
    if (alg === -8) return null;
    if (alg === -35) return 'sha384';
    if (alg === -36) return 'sha512';
    return 'sha256';
  }

  app.post('/api/admin/quick-pin', requireAdminAuth, (req, res) => {
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!/^\d{4,6}$/.test(pin)) {
      res.status(400).json({ error: 'أدخل رمز PIN من 4 إلى 6 أرقام فقط' });
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(pin, salt);
    const store = ensureStoreFile();
    store.quickPinSalt = salt;
    store.quickPinHash = hash;
    writeStoreFile(store);
    res.json({ ok: true });
  });

  app.delete('/api/admin/quick-pin', requireAdminAuth, (_req, res) => {
    const store = ensureStoreFile();
    store.quickPinSalt = null;
    store.quickPinHash = null;
    writeStoreFile(store);
    res.json({ ok: true });
  });

  app.post('/api/admin/quick-pin/login', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح بها، حاول بعد ${Math.ceil((rate.retryAfterSec || 60) / 60)} دقيقة`,
      });
      return;
    }

    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    const store = ensureStoreFile();
    if (!store.quickPinHash || !store.quickPinSalt) {
      res.status(400).json({ error: 'لم يتم تفعيل رمز PIN السريع بعد' });
      return;
    }

    const derivedBuf = Buffer.from(hashPasswordScrypt(pin, store.quickPinSalt), 'hex');
    const storedBuf = Buffer.from(store.quickPinHash, 'hex');
    if (
      !pin ||
      derivedBuf.length !== storedBuf.length ||
      !crypto.timingSafeEqual(derivedBuf, storedBuf)
    ) {
      recordFailedLoginAttempt(clientIp);
      res.status(401).json({ error: 'رمز PIN السريع غير صحيح' });
      return;
    }

    clearLoginAttempts(clientIp);
    const token = signToken({
      role: 'admin',
      v: store.tokenVersion || 1,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true, token });
  });

  app.post('/api/admin/biometric/register-challenge', requireAdminAuth, (_req, res) => {
    const { challengeId, challenge } = issueBiometricChallenge('register');
    res.json({ challengeId, challenge });
  });

  app.post('/api/admin/biometric/register', requireAdminAuth, (req, res) => {
    const challengeId =
      typeof req.body?.challengeId === 'string' ? req.body.challengeId : '';
    const credentialId =
      typeof req.body?.credentialId === 'string'
        ? req.body.credentialId.trim()
        : '';
    let publicKeySpki =
      typeof req.body?.publicKeySpki === 'string'
        ? req.body.publicKeySpki.trim()
        : '';
    const attestationObject =
      typeof req.body?.attestationObject === 'string'
        ? req.body.attestationObject.trim()
        : '';
    let alg = typeof req.body?.alg === 'number' ? req.body.alg : -7;
    const label =
      typeof req.body?.label === 'string'
        ? req.body.label.trim().slice(0, 80)
        : 'جهاز المالك';

    if (!challengeId || !consumeBiometricChallenge(challengeId, 'register')) {
      res.status(400).json({ error: 'انتهت صلاحية جلسة تسجيل البصمة، حاول مرة أخرى' });
      return;
    }

    if (!publicKeySpki && attestationObject) {
      const extracted = extractSpkiFromAttestationObject(attestationObject);
      if (extracted) {
        publicKeySpki = extracted.spkiB64;
        alg = extracted.alg;
      }
    }

    if (!credentialId || !publicKeySpki) {
      res.status(400).json({ error: 'بيانات البصمة غير مكتملة' });
      return;
    }

    try {
      crypto.createPublicKey({
        key: Buffer.from(publicKeySpki, 'base64url'),
        format: 'der',
        type: 'spki',
      });
    } catch {
      res.status(400).json({ error: 'تعذر قراءة مفتاح البصمة من الجهاز' });
      return;
    }

    const store = ensureStoreFile();
    const filtered = store.adminBiometrics.filter(
      (b) => b.credentialId !== credentialId
    );
    filtered.unshift({
      id: `bio-${Date.now()}`,
      credentialId,
      publicKeySpki,
      alg,
      label,
      createdAt: new Date().toISOString(),
    });
    store.adminBiometrics = filtered.slice(0, 5);
    writeStoreFile(store);
    res.json({ ok: true });
  });

  app.post('/api/admin/biometric/login-challenge', (_req, res) => {
    const store = ensureStoreFile();
    if (store.adminBiometrics.length === 0) {
      res.status(400).json({ error: 'لم يتم تفعيل البصمة لتطبيق الإدارة بعد' });
      return;
    }
    const { challengeId, challenge } = issueBiometricChallenge('login');
    res.json({
      challengeId,
      challenge,
      allowCredentials: store.adminBiometrics.map((b) => b.credentialId),
    });
  });

  app.post('/api/admin/biometric/verify', (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      res.status(429).json({
        error: `تم تجاوز عدد المحاولات المسموح بها، حاول بعد ${Math.ceil((rate.retryAfterSec || 60) / 60)} دقيقة`,
      });
      return;
    }

    const challengeId =
      typeof req.body?.challengeId === 'string' ? req.body.challengeId : '';
    const credentialId =
      typeof req.body?.credentialId === 'string'
        ? req.body.credentialId.trim()
        : '';
    const clientDataJSON =
      typeof req.body?.clientDataJSON === 'string'
        ? req.body.clientDataJSON
        : '';
    const authenticatorData =
      typeof req.body?.authenticatorData === 'string'
        ? req.body.authenticatorData
        : '';
    const signature =
      typeof req.body?.signature === 'string' ? req.body.signature : '';

    const expectedChallenge = consumeBiometricChallenge(challengeId, 'login');
    if (!expectedChallenge) {
      res.status(400).json({ error: 'انتهت مهلة البصمة، أعد المحاولة' });
      return;
    }

    const store = ensureStoreFile();
    const cred = store.adminBiometrics.find(
      (b) => b.credentialId === credentialId
    );
    if (!cred) {
      recordFailedLoginAttempt(clientIp);
      res.status(401).json({ error: 'هذه البصمة غير مسجلة لتطبيق الإدارة' });
      return;
    }

    try {
      const clientDataBuf = Buffer.from(clientDataJSON, 'base64url');
      const clientData = JSON.parse(clientDataBuf.toString('utf8')) as {
        type?: string;
        challenge?: string;
      };
      if (
        clientData.type !== 'webauthn.get' ||
        clientData.challenge !== expectedChallenge
      ) {
        recordFailedLoginAttempt(clientIp);
        res.status(401).json({ error: 'تعذر التحقق من بصمة الدخول' });
        return;
      }

      const authDataBuf = Buffer.from(authenticatorData, 'base64url');
      if (authDataBuf.length < 37) {
        recordFailedLoginAttempt(clientIp);
        res.status(401).json({ error: 'بيانات البصمة غير صالحة' });
        return;
      }
      const flags = authDataBuf[32];
      const userPresent = (flags & 0x01) !== 0;
      const userVerified = (flags & 0x04) !== 0;
      if (!userPresent || !userVerified) {
        recordFailedLoginAttempt(clientIp);
        res.status(401).json({ error: 'لم يتم التحقق من هوية المستخدم بالبصمة' });
        return;
      }

      const clientDataHash = crypto
        .createHash('sha256')
        .update(clientDataBuf)
        .digest();
      const signedData = Buffer.concat([authDataBuf, clientDataHash]);
      const sigBuf = Buffer.from(signature, 'base64url');
      const pubKey = crypto.createPublicKey({
        key: Buffer.from(cred.publicKeySpki, 'base64url'),
        format: 'der',
        type: 'spki',
      });

      const valid = crypto.verify(
        getDigestAlgForCose(cred.alg),
        signedData,
        pubKey,
        sigBuf
      );
      if (!valid) {
        recordFailedLoginAttempt(clientIp);
        res.status(401).json({ error: 'توقيع البصمة غير صحيح' });
        return;
      }
    } catch {
      recordFailedLoginAttempt(clientIp);
      res.status(401).json({ error: 'تعذر التحقق من البصمة' });
      return;
    }

    clearLoginAttempts(clientIp);
    const token = signToken({
      role: 'admin',
      v: store.tokenVersion || 1,
      exp: Date.now() + 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true, token });
  });

  app.delete('/api/admin/biometric', requireAdminAuth, (_req, res) => {
    const store = ensureStoreFile();
    store.adminBiometrics = [];
    writeStoreFile(store);
    res.json({ ok: true });
  });

  // --- Admin License Management Routes ---
  app.get('/api/admin/licenses', requireAdminAuth, (_req, res) => {
    const store = ensureStoreFile();
    const sorted = [...store.licenses].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
    res.json({ licenses: sorted });
  });

  app.post('/api/admin/licenses', requireAdminAuth, (req, res) => {
    const store = ensureStoreFile();
    const customerName =
      typeof req.body?.customerName === 'string'
        ? req.body.customerName.trim().slice(0, 120)
        : '';
    if (!customerName) {
      res.status(400).json({ error: 'اكتب اسم العميل أو المعرض' });
      return;
    }

    const phone =
      typeof req.body?.phone === 'string'
        ? req.body.phone.trim().slice(0, 30)
        : '';
    const notes =
      typeof req.body?.notes === 'string'
        ? req.body.notes.trim().slice(0, 400)
        : '';

    const rawDuration = req.body?.durationDays;
    let durationDays: number | null = null;
    if (rawDuration !== null && rawDuration !== undefined && rawDuration !== '') {
      const parsedDays = Math.round(Number(rawDuration));
      if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
        res.status(400).json({ error: 'مدة الصلاحية غير صالحة' });
        return;
      }
      durationDays = parsedDays;
    }

    const maxDevicesRaw = Math.round(Number(req.body?.maxDevices) || 1);
    const maxDevices = Math.min(10, Math.max(1, maxDevicesRaw));

    const rawScope = req.body?.appScope;
    const appScope: 'installments' | 'students' | 'all' =
      IS_STUDENTS_ONLY_DEPLOYMENT
        ? 'students'
        : rawScope === 'installments' || rawScope === 'students'
          ? rawScope
          : 'all';

    let code =
      typeof req.body?.customCode === 'string' && req.body.customCode.trim()
        ? normalizeLicenseCode(req.body.customCode).slice(0, 36)
        : generateLicenseCode(appScope);

    if (code.length < 4) {
      res.status(400).json({ error: 'كلمة السر قصيرة جداً' });
      return;
    }

    while (store.licenses.some((l) => l.code === code)) {
      if (typeof req.body?.customCode === 'string' && req.body.customCode.trim()) {
        res.status(409).json({ error: 'كلمة السر هذه مستخدمة بالفعل لعميل آخر' });
        return;
      }
      code = generateLicenseCode(appScope);
    }

    const now = new Date().toISOString();
    const license: LicenseRecord = {
      id: `lic-${Date.now()}`,
      code,
      customerName,
      phone,
      appScope,
      status: 'active',
      durationDays,
      expiresAt: null, // Starts counting on first activation unless renewed later
      maxDevices,
      boundDevices: [],
      notes,
      createdAt: now,
      updatedAt: now,
    };

    store.licenses.unshift(license);
    writeStoreFile(store);
    res.status(201).json({ license });
  });

  app.patch('/api/admin/licenses/:id', requireAdminAuth, (req, res) => {
    const store = ensureStoreFile();
    const idx = store.licenses.findIndex((l) => l.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'الترخيص غير موجود' });
      return;
    }

    const current = { ...store.licenses[idx] };
    const body = req.body || {};

    if (body.status === 'active' || body.status === 'suspended') {
      current.status = body.status;
    }
    if (
      body.appScope === 'all' ||
      body.appScope === 'installments' ||
      body.appScope === 'students'
    ) {
      current.appScope = body.appScope;
    }
    if (body.clearDevices === true) {
      current.boundDevices = [];
    }
    if (typeof body.maxDevices === 'number') {
      current.maxDevices = Math.min(10, Math.max(1, Math.round(body.maxDevices)));
    }
    if (body.makeLifetime === true) {
      current.durationDays = null;
      current.expiresAt = null;
    } else if (typeof body.extendDays === 'number' && body.extendDays > 0) {
      const addDays = Math.min(3650, Math.round(body.extendDays));
      const baseTime =
        current.expiresAt && Date.parse(current.expiresAt) > Date.now()
          ? Date.parse(current.expiresAt)
          : Date.now();
      const nextExpiry = new Date(baseTime);
      nextExpiry.setDate(nextExpiry.getDate() + addDays);
      current.expiresAt = nextExpiry.toISOString();
      current.durationDays =
        (current.durationDays || 0) + addDays;
    }
    if (typeof body.notes === 'string') {
      current.notes = body.notes.trim().slice(0, 400);
    }

    current.updatedAt = new Date().toISOString();
    store.licenses[idx] = current;
    writeStoreFile(store);
    res.json({ license: current });
  });

  app.delete('/api/admin/licenses/:id', requireAdminAuth, (req, res) => {
    const store = ensureStoreFile();
    const before = store.licenses.length;
    store.licenses = store.licenses.filter((l) => l.id !== req.params.id);
    if (store.licenses.length === before) {
      res.status(404).json({ error: 'الترخيص غير موجود' });
      return;
    }
    writeStoreFile(store);
    res.json({ ok: true });
  });

  app.get('/api/admin/download-project-zip', requireAdminAuth, (_req, res) => {
    try {
      const entries = collectCleanProjectZipEntries(__dirname);
      const zipBuf = createZipBuffer(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="daftar-aqsati-full-project.zip"'
      );
      res.setHeader('Content-Length', String(zipBuf.length));
      res.send(zipBuf);
    } catch {
      res.status(500).json({ error: 'تعذر تجهيز ملف المشروع المضغوط' });
    }
  });

  app.get('/api/admin/download-students-zip', requireAdminAuth, (_req, res) => {
    try {
      const entries = collectStandaloneStudentsZipEntries(__dirname);
      const zipBuf = createZipBuffer(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="hany-students-manager-standalone.zip"'
      );
      res.setHeader('Content-Length', String(zipBuf.length));
      res.send(zipBuf);
    } catch {
      res.status(500).json({ error: 'تعذر تجهيز نسخة برنامج الطلبة المنفصلة' });
    }
  });

  // --- Client Activation & Verification Routes ---
  app.post('/api/licenses/activate', (req, res) => {
    const store = ensureStoreFile();
    const rawCode =
      typeof req.body?.code === 'string' ? req.body.code : '';
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim().slice(0, 80)
        : '';
    const deviceLabel =
      typeof req.body?.deviceLabel === 'string'
        ? req.body.deviceLabel.trim().slice(0, 100)
        : 'جهاز غير معروف';

    const code = normalizeLicenseCode(rawCode);
    if (!code || !deviceId) {
      res.status(400).json({ error: 'أدخل كلمة سر التفعيل بشكل صحيح' });
      return;
    }

    const idx = store.licenses.findIndex((l) => l.code === code);
    if (idx === -1) {
      res.status(404).json({ error: 'كلمة سر التفعيل غير صحيحة' });
      return;
    }

    const requestedAppScope =
      req.body?.appScope === 'students' ? 'students' : 'installments';

    const license = { ...store.licenses[idx] };
    const effectiveScope = license.appScope || 'all';
    if (effectiveScope !== 'all' && effectiveScope !== requestedAppScope) {
      res.status(403).json({
        error:
          effectiveScope === 'students'
            ? 'كلمة السر هذه مخصصة لبرنامج متابعة الطلاب فقط'
            : 'كلمة السر هذه مخصصة لبرنامج دفتر الأقساط فقط',
        reason: 'wrong_app',
      });
      return;
    }
    if (license.status !== 'active') {
      res.status(403).json({
        error: 'تم إيقاف هذه الرخصة من لوحة الإدارة، تواصل مع البائع',
        reason: 'suspended',
      });
      return;
    }

    if (isLicenseExpired(license)) {
      res.status(403).json({
        error: 'انتهت صلاحية هذا الاشتراك، تواصل مع البائع للتجديد',
        reason: 'expired',
      });
      return;
    }

    const now = new Date().toISOString();
    const existingDeviceIdx = license.boundDevices.findIndex(
      (d) => d.deviceId === deviceId
    );

    if (existingDeviceIdx >= 0) {
      license.boundDevices[existingDeviceIdx] = {
        ...license.boundDevices[existingDeviceIdx],
        label: deviceLabel || license.boundDevices[existingDeviceIdx].label,
        lastSeenAt: now,
      };
    } else {
      if (license.boundDevices.length >= license.maxDevices) {
        res.status(403).json({
          error: `كلمة السر مفعلة بالفعل على الحد الأقصى (${license.maxDevices} جهاز). اطلب فك الربط من الإدارة.`,
          reason: 'device_limit',
        });
        return;
      }
      license.boundDevices.push({
        deviceId,
        label: deviceLabel,
        activatedAt: now,
        lastSeenAt: now,
      });
    }

    // Start expiry clock on first activation if durationDays is set and expiresAt wasn't set yet
    if (license.durationDays && !license.expiresAt) {
      license.expiresAt = addDaysFromNowISO(license.durationDays);
    }

    license.updatedAt = now;
    store.licenses[idx] = license;
    writeStoreFile(store);

    res.json({
      valid: true,
      license: {
        code: license.code,
        customerName: license.customerName,
        expiresAt: license.expiresAt,
        durationDays: license.durationDays,
        status: license.status,
      },
    });
  });

  app.post('/api/licenses/verify', (req, res) => {
    const store = ensureStoreFile();
    const rawCode =
      typeof req.body?.code === 'string' ? req.body.code : '';
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim().slice(0, 80)
        : '';

    const code = normalizeLicenseCode(rawCode);
    if (!code || !deviceId) {
      res.json({ valid: false, reason: 'invalid_input' });
      return;
    }

    const idx = store.licenses.findIndex((l) => l.code === code);
    if (idx === -1) {
      res.json({ valid: false, reason: 'not_found' });
      return;
    }

    const requestedAppScope =
      req.body?.appScope === 'students' ? 'students' : 'installments';

    const license = { ...store.licenses[idx] };
    const effectiveScope = license.appScope || 'all';
    if (effectiveScope !== 'all' && effectiveScope !== requestedAppScope) {
      res.json({ valid: false, reason: 'wrong_app' });
      return;
    }
    if (license.status !== 'active') {
      res.json({ valid: false, reason: 'suspended' });
      return;
    }

    if (isLicenseExpired(license)) {
      res.json({ valid: false, reason: 'expired' });
      return;
    }

    const deviceIdx = license.boundDevices.findIndex(
      (d) => d.deviceId === deviceId
    );
    if (deviceIdx === -1) {
      res.json({ valid: false, reason: 'device_unlinked' });
      return;
    }

    license.boundDevices[deviceIdx] = {
      ...license.boundDevices[deviceIdx],
      lastSeenAt: new Date().toISOString(),
    };
    store.licenses[idx] = license;
    writeStoreFile(store);

    res.json({
      valid: true,
      license: {
        code: license.code,
        customerName: license.customerName,
        expiresAt: license.expiresAt,
        durationDays: license.durationDays,
        status: license.status,
      },
    });
  });

  // --- Background Web Push (VAPID) Storage & Endpoints ---
  interface PushDueItem {
    name: string;
    nextDueDate: string;
    monthlyInstallment: number;
  }

  interface PushDeviceRecord {
    deviceId: string;
    appKind?: 'installments' | 'students';
    subscription: webpush.PushSubscription;
    customerName: string;
    dueItems: PushDueItem[];
    timezoneOffsetMin: number;
    lastNotifiedDate: string | null;
    updatedAt: string;
  }

  interface PushStoreFile {
    vapidPublicKey: string;
    vapidPrivateKey: string;
    subscriptions: PushDeviceRecord[];
  }

  function ensurePushStore(): PushStoreFile {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(PUSH_STORE_PATH)) {
      try {
        const raw = fs.readFileSync(PUSH_STORE_PATH, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PushStoreFile>;
        if (parsed.vapidPublicKey && parsed.vapidPrivateKey) {
          return {
            vapidPublicKey: parsed.vapidPublicKey,
            vapidPrivateKey: parsed.vapidPrivateKey,
            subscriptions: Array.isArray(parsed.subscriptions)
              ? parsed.subscriptions
              : [],
          };
        }
      } catch {
        // Regenerate below if corrupted
      }
    }
    const keys = webpush.generateVAPIDKeys();
    const initial: PushStoreFile = {
      vapidPublicKey: process.env.VAPID_PUBLIC_KEY?.trim() || keys.publicKey,
      vapidPrivateKey: process.env.VAPID_PRIVATE_KEY?.trim() || keys.privateKey,
      subscriptions: [],
    };
    fs.writeFileSync(PUSH_STORE_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }

  function writePushStore(store: PushStoreFile): void {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmp = `${PUSH_STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, PUSH_STORE_PATH);
  }

  function getPushVapidDetails() {
    const pushStore = ensurePushStore();
    webpush.setVapidDetails(
      'mailto:hany44ashraf@gmail.com',
      pushStore.vapidPublicKey,
      pushStore.vapidPrivateKey
    );
    return pushStore;
  }

  function sanitizeDueItems(raw: unknown): PushDueItem[] {
    if (!Array.isArray(raw)) return [];
    const out: PushDueItem[] = [];
    for (const item of raw.slice(0, 300)) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 80) : '';
      const nextDueDate =
        typeof obj.nextDueDate === 'string'
          ? obj.nextDueDate.trim().slice(0, 12)
          : '';
      const monthlyInstallment = Math.max(
        0,
        Math.round(Number(obj.monthlyInstallment) || 0)
      );
      if (name && /^\d{4}-\d{2}-\d{2}$/.test(nextDueDate)) {
        out.push({ name, nextDueDate, monthlyInstallment });
      }
    }
    return out;
  }

  function getLocalTodayISO(timezoneOffsetMin: number): string {
    const offsetMs = (Number.isFinite(timezoneOffsetMin) ? timezoneOffsetMin : -120) * 60_000;
    const localMs = Date.now() - offsetMs;
    const d = new Date(localMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function buildDueNotificationPayload(
    dueItems: PushDueItem[],
    localTodayISO: string,
    appKind: 'installments' | 'students' = 'installments'
  ): { title: string; body: string; tag: string; url: string; icon: string } | null {
    const overdue = dueItems.filter((item) => item.nextDueDate < localTodayISO);
    const dueToday = dueItems.filter((item) => item.nextDueDate === localTodayISO);
    const total = overdue.length + dueToday.length;
    if (total === 0) return null;

    const first = overdue[0] || dueToday[0];
    const parts: string[] = [];
    if (overdue.length > 0) parts.push(`متأخر: ${overdue.length}`);
    if (dueToday.length > 0) parts.push(`مستحق اليوم: ${dueToday.length}`);

    if (appKind === 'students') {
      return {
        title: 'تنبيه مواعيد الطلاب — متابعة الطلاب',
        body: `${parts.join(' · ')} — الطالب: ${first.name} (${first.monthlyInstallment.toLocaleString('en-US')} ج)`,
        tag: `students-due-${localTodayISO}`,
        url: '/students?tab=reminders',
        icon: '/students-192x192.png',
      };
    }

    return {
      title: 'تنبيه مواعيد الأقساط — دفتر الأقساط',
      body: `${parts.join(' · ')} — العميل: ${first.name} (${first.monthlyInstallment.toLocaleString('en-US')} ج)`,
      tag: `aqsati-due-${localTodayISO}`,
      url: '/?tab=reminders',
      icon: '/pwa-192x192.png',
    };
  }

  async function sendDuePushIfNeeded(record: PushDeviceRecord): Promise<'sent' | 'gone' | 'skip'> {
    const pushStore = getPushVapidDetails();
    void pushStore;
    const localTodayISO = getLocalTodayISO(record.timezoneOffsetMin);
    if (record.lastNotifiedDate === localTodayISO) return 'skip';
    const payload = buildDueNotificationPayload(
      record.dueItems,
      localTodayISO,
      record.appKind === 'students' ? 'students' : 'installments'
    );
    if (!payload) return 'skip';

    try {
      await webpush.sendNotification(record.subscription, JSON.stringify(payload), {
        TTL: 60 * 60 * 12,
        urgency: 'high',
      });
      return 'sent';
    } catch (err: unknown) {
      const statusCode =
        typeof err === 'object' && err !== null && 'statusCode' in err
          ? Number((err as { statusCode?: number }).statusCode)
          : 0;
      if (statusCode === 404 || statusCode === 410) {
        return 'gone';
      }
      return 'skip';
    }
  }

  app.get('/api/push/vapid-public-key', (_req, res) => {
    const pushStore = ensurePushStore();
    res.json({ publicKey: pushStore.vapidPublicKey });
  });

  app.post('/api/push/subscribe', (req, res) => {
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim().slice(0, 80)
        : '';
    const sub = req.body?.subscription as webpush.PushSubscription | undefined;
    if (!deviceId || !sub || typeof sub.endpoint !== 'string' || !sub.keys) {
      res.status(400).json({ error: 'بيانات اشتراك الإشعارات غير مكتملة' });
      return;
    }

    const pushStore = ensurePushStore();
    const dueItems = sanitizeDueItems(req.body?.dueItems);
    const timezoneOffsetMin =
      typeof req.body?.timezoneOffsetMin === 'number'
        ? req.body.timezoneOffsetMin
        : -120;
    const customerName =
      typeof req.body?.customerName === 'string'
        ? req.body.customerName.trim().slice(0, 80)
        : '';

    const appKind: 'installments' | 'students' =
      req.body?.appKind === 'students' ? 'students' : 'installments';

    const idx = pushStore.subscriptions.findIndex((s) => s.deviceId === deviceId);
    const nextRecord: PushDeviceRecord = {
      deviceId,
      appKind,
      subscription: sub,
      customerName,
      dueItems,
      timezoneOffsetMin,
      lastNotifiedDate: idx >= 0 ? pushStore.subscriptions[idx].lastNotifiedDate : null,
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) {
      pushStore.subscriptions[idx] = nextRecord;
    } else {
      pushStore.subscriptions.unshift(nextRecord);
    }
    writePushStore(pushStore);
    res.json({ ok: true });
  });

  app.post('/api/push/sync-reminders', (req, res) => {
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim().slice(0, 80)
        : '';
    if (!deviceId) {
      res.status(400).json({ error: 'deviceId مطلوب' });
      return;
    }
    const pushStore = ensurePushStore();
    const idx = pushStore.subscriptions.findIndex((s) => s.deviceId === deviceId);
    if (idx === -1) {
      res.status(404).json({ error: 'الجهاز غير مشترك في الإشعارات بعد' });
      return;
    }

    pushStore.subscriptions[idx] = {
      ...pushStore.subscriptions[idx],
      dueItems: sanitizeDueItems(req.body?.dueItems),
      timezoneOffsetMin:
        typeof req.body?.timezoneOffsetMin === 'number'
          ? req.body.timezoneOffsetMin
          : pushStore.subscriptions[idx].timezoneOffsetMin,
      updatedAt: new Date().toISOString(),
    };
    writePushStore(pushStore);
    res.json({ ok: true });
  });

  app.post('/api/push/unsubscribe', (req, res) => {
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim().slice(0, 80)
        : '';
    if (!deviceId) {
      res.json({ ok: true });
      return;
    }
    const pushStore = ensurePushStore();
    pushStore.subscriptions = pushStore.subscriptions.filter(
      (s) => s.deviceId !== deviceId
    );
    writePushStore(pushStore);
    res.json({ ok: true });
  });

  app.post('/api/push/test', (req, res) => {
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim().slice(0, 80)
        : '';
    const delaySec = Math.min(10, Math.max(0, Math.round(Number(req.body?.delaySec) || 0)));

    const pushStore = getPushVapidDetails();
    const record = pushStore.subscriptions.find((s) => s.deviceId === deviceId);
    if (!record) {
      res.status(404).json({ error: 'فعّل الإشعارات أولاً لتجربة الإرسال في الخلفية' });
      return;
    }

    const localTodayISO = getLocalTodayISO(record.timezoneOffsetMin);
    const appKind: 'installments' | 'students' =
      req.body?.appKind === 'students' || record.appKind === 'students'
        ? 'students'
        : 'installments';
    const dynamicPayload = buildDueNotificationPayload(
      record.dueItems,
      localTodayISO,
      appKind
    );
    const payload =
      dynamicPayload ||
      (appKind === 'students'
        ? {
            title: 'تجربة إشعار متابعة الطلاب',
            body: 'ممتاز! إشعارات الطلاب والحصص تعمل الآن وتصلك حتى عندما يكون التطبيق مغلقاً.',
            tag: 'students-test-push',
            url: '/students?tab=reminders',
            icon: '/students-192x192.png',
          }
        : {
            title: 'تجربة إشعار دفتر الأقساط',
            body: 'ممتاز! إشعارات الأقساط تعمل الآن وتصلك حتى عندما يكون التطبيق مغلقاً.',
            tag: 'aqsati-test-push',
            url: '/?tab=reminders',
            icon: '/pwa-192x192.png',
          });

    const sendNow = async () => {
      try {
        await webpush.sendNotification(record.subscription, JSON.stringify(payload), {
          TTL: 300,
          urgency: 'high',
        });
      } catch {
        // Ignore background delayed push errors
      }
    };

    if (delaySec > 0) {
      setTimeout(() => {
        void sendNow();
      }, delaySec * 1000);
      res.json({ ok: true, scheduledInSec: delaySec });
      return;
    }

    void sendNow().then(() => {
      res.json({ ok: true, scheduledInSec: 0 });
    });
  });

  const runPushReminderSweep = async () => {
    const pushStore = ensurePushStore();
    if (pushStore.subscriptions.length === 0) return;

    let changed = false;
    const kept: PushDeviceRecord[] = [];
    for (const rec of pushStore.subscriptions) {
      const outcome = await sendDuePushIfNeeded(rec);
      if (outcome === 'gone') {
        changed = true;
        continue;
      }
      if (outcome === 'sent') {
        changed = true;
        kept.push({
          ...rec,
          lastNotifiedDate: getLocalTodayISO(rec.timezoneOffsetMin),
        });
      } else {
        kept.push(rec);
      }
    }
    if (changed) {
      pushStore.subscriptions = kept;
      writePushStore(pushStore);
    }
  };

  setTimeout(() => {
    void runPushReminderSweep();
  }, 10_000);
  setInterval(() => {
    void runPushReminderSweep();
  }, 15 * 60 * 1000);

  const adminPortalPath = getAdminPortalPath();
  const ownerManifestPath = `${adminPortalPath}/manifest.webmanifest`;
  const studentsPortalPath = '/students';
  const studentsManifestPath = '/students/manifest.webmanifest';
  const studentsOwnerPortalPath = '/students-owner-9482';
  const studentsOwnerManifestPath = `${studentsOwnerPortalPath}/manifest.webmanifest`;

  app.get(ownerManifestPath, (_req, res) => {
    res.type('application/manifest+json').send(
      JSON.stringify({
        id: adminPortalPath,
        name: IS_STUDENTS_ONLY_DEPLOYMENT
          ? 'إدارة HANY STUDENTS MANAGER'
          : 'إدارة دفتر الأقساط',
        short_name: IS_STUDENTS_ONLY_DEPLOYMENT ? 'إدارة الطلبة' : 'إدارة الأقساط',
        description: IS_STUDENTS_ONLY_DEPLOYMENT
          ? 'لوحة إدارة التراخيص وكلمات مرور برنامج HANY STUDENTS MANAGER.'
          : 'لوحة إدارة التراخيص وكلمات مرور تطبيق دفتر الأقساط.',
        theme_color: '#1B3358',
        background_color: '#132642',
        display: 'standalone',
        orientation: 'portrait',
        dir: 'rtl',
        lang: 'ar',
        start_url: adminPortalPath,
        scope: adminPortalPath,
        icons: IS_STUDENTS_ONLY_DEPLOYMENT
          ? [
              {
                src: '/students-admin-192x192.png',
                sizes: '192x192',
                type: 'image/png',
                purpose: 'any',
              },
              {
                src: '/students-admin-512x512.png',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'any',
              },
              {
                src: '/students-admin-maskable-512x512.png',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'maskable',
              },
            ]
          : [
              {
                src: '/pwa-192x192.png?v=3',
                sizes: '192x192',
                type: 'image/png',
                purpose: 'any',
              },
              {
                src: '/pwa-512x512.png?v=3',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'any',
              },
              {
                src: '/pwa-maskable-512x512.png?v=3',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'maskable',
              },
            ],
      })
    );
  });

  app.get(studentsManifestPath, (_req, res) => {
    const scopeRoot = IS_STUDENTS_ONLY_DEPLOYMENT ? '/' : studentsPortalPath;
    res.type('application/manifest+json').send(
      JSON.stringify({
        id: scopeRoot,
        name: 'HANY STUDENTS MANAGER',
        short_name: 'HANY STUDENTS',
        description:
          'إدارة الطلاب والمجموعات والحضور والاشتراكات والدرجات وجدول الحصص.',
        theme_color: '#1E3A5F',
        background_color: '#0F203A',
        display: 'standalone',
        orientation: 'portrait',
        dir: 'rtl',
        lang: 'ar',
        start_url: scopeRoot,
        scope: scopeRoot,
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
      })
    );
  });

  app.get(studentsOwnerManifestPath, (_req, res) => {
    res.type('application/manifest+json').send(
      JSON.stringify({
        id: studentsOwnerPortalPath,
        name: 'إدارة HANY STUDENTS MANAGER',
        short_name: 'إدارة الطلبة',
        description: 'لوحة إدارة التراخيص وكلمات مرور برنامج HANY STUDENTS MANAGER.',
        theme_color: '#1E3A5F',
        background_color: '#0A1B34',
        display: 'standalone',
        orientation: 'portrait',
        dir: 'rtl',
        lang: 'ar',
        start_url: studentsOwnerPortalPath,
        scope: studentsOwnerPortalPath,
        icons: [
          {
            src: '/students-admin-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/students-admin-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/students-admin-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      })
    );
  });

  const applyPortalHeadMeta = (
    html: string,
    opts: {
      title: string;
      shortTitle: string;
      description: string;
      portal: 'installments' | 'students' | 'owner' | 'owner-students';
      appleTouchIcon: string;
      svgIcon: string;
      pngIcon: string;
      manifestHref: string;
    }
  ): string => {
    let out = html
      .replace(/<title>[\s\S]*?<\/title>/i, `<title>${opts.title}</title>`)
      .replace(
        /<meta\s+name="apple-mobile-web-app-title"\s+content="[^"]*"\s*\/?>/i,
        `<meta name="apple-mobile-web-app-title" content="${opts.shortTitle}" />`
      )
      .replace(
        /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
        `<meta name="description" content="${opts.description}" />`
      )
      .replace(
        /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
        `<meta property="og:title" content="${opts.title}" />`
      )
      .replace(
        /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
        `<meta property="og:description" content="${opts.description}" />`
      )
      .replace(
        /<link\s+rel="apple-touch-icon"[^>]*>/i,
        `<link rel="apple-touch-icon" href="${opts.appleTouchIcon}" />`
      )
      .replace(
        /<link\s+rel="icon"\s+type="image\/svg\+xml"[^>]*>/i,
        `<link rel="icon" type="image/svg+xml" href="${opts.svgIcon}" />`
      )
      .replace(
        /<link\s+rel="icon"\s+type="image\/png"[^>]*>/i,
        `<link rel="icon" type="image/png" sizes="192x192" href="${opts.pngIcon}" />`
      );

    if (/<meta\s+name="app-portal"[^>]*>/i.test(out)) {
      out = out.replace(
        /<meta\s+name="app-portal"[^>]*>/i,
        `<meta name="app-portal" content="${opts.portal}" />`
      );
    } else {
      out = out.replace(
        /<\/head>/i,
        `    <meta name="app-portal" content="${opts.portal}" />\n  </head>`
      );
    }

    const manifestTag = `<link rel="manifest" href="${opts.manifestHref}" crossorigin="use-credentials">`;
    if (/<link\s+rel="manifest"[^>]*>/i.test(out)) {
      out = out.replace(/<link\s+rel="manifest"[^>]*>/gi, manifestTag);
    } else {
      out = out.replace(/<\/head>/i, `    ${manifestTag}\n  </head>`);
    }

    return out;
  };

  const injectInstallmentsPortalMeta = (html: string): string =>
    applyPortalHeadMeta(html, {
      title: 'دفتر الأقساط',
      shortTitle: 'دفتر الأقساط',
      description:
        'نظام متكامل لإدارة تقسيط السيارات والعملاء والتحصيل، مع حاسبة المقدم والأقساط ومرفقات البطاقة والرخصة.',
      portal: 'installments',
      appleTouchIcon: '/apple-touch-icon.png?v=3',
      svgIcon: '/icon.svg?v=3',
      pngIcon: '/pwa-192x192.png?v=3',
      manifestHref: '/manifest.webmanifest',
    });

  const injectOwnerPortalMeta = (html: string): string =>
    applyPortalHeadMeta(html, {
      title: 'إدارة التراخيص — دفتر الأقساط',
      shortTitle: 'إدارة الأقساط',
      description: 'لوحة إدارة التراخيص وكلمات مرور تطبيق دفتر الأقساط.',
      portal: 'owner',
      appleTouchIcon: '/apple-touch-icon.png?v=3',
      svgIcon: '/icon.svg?v=3',
      pngIcon: '/pwa-192x192.png?v=3',
      manifestHref: ownerManifestPath,
    });

  const injectStudentsPortalMeta = (html: string): string =>
    applyPortalHeadMeta(html, {
      title: 'HANY STUDENTS MANAGER',
      shortTitle: 'HANY STUDENTS',
      description:
        'إدارة الطلاب والمجموعات والحضور والاشتراكات والدرجات وجدول الحصص.',
      portal: 'students',
      appleTouchIcon: '/students-apple-touch-icon.png',
      svgIcon: '/students-icon.svg',
      pngIcon: '/students-192x192.png',
      manifestHref: studentsManifestPath,
    });

  const injectStudentsOwnerPortalMeta = (html: string): string =>
    applyPortalHeadMeta(html, {
      title: 'إدارة التراخيص — HANY STUDENTS MANAGER',
      shortTitle: 'إدارة الطلبة',
      description: 'لوحة إدارة التراخيص وكلمات مرور برنامج HANY STUDENTS MANAGER.',
      portal: 'owner-students',
      appleTouchIcon: '/students-admin-apple-touch-icon.png',
      svgIcon: '/students-admin-icon.svg',
      pngIcon: '/students-admin-192x192.png',
      manifestHref: studentsOwnerManifestPath,
    });

  // Serve pre-built client web bundle ZIP as a direct attachment download for phones
  app.get('/daftar-aqsati.zip', (_req, res) => {
    const candidates = [
      path.join(__dirname, 'public', 'daftar-aqsati.zip'),
      path.join(DIST_DIR, 'daftar-aqsati.zip'),
    ];
    const targetZip = candidates.find((p) => fs.existsSync(p));
    if (!targetZip) {
      res.status(404).json({ error: 'حزمة التحميل غير متوفرة حالياً' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="daftar-aqsati.zip"'
    );
    res.sendFile(targetZip);
  });

  // --- Frontend Serving (Vite Dev Middleware or Static Prod) ---
  if (process.env.NODE_ENV === 'production' && fs.existsSync(DIST_DIR)) {
    const readDistHtml = () =>
      fs.readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');

    app.get(adminPortalPath, (_req, res) => {
      const html = readDistHtml();
      res
        .status(200)
        .type('html')
        .send(
          IS_STUDENTS_ONLY_DEPLOYMENT
            ? injectStudentsOwnerPortalMeta(html)
            : injectOwnerPortalMeta(html)
        );
    });
    app.get(studentsOwnerPortalPath, (_req, res) => {
      res
        .status(200)
        .type('html')
        .send(injectStudentsOwnerPortalMeta(readDistHtml()));
    });
    app.get([studentsPortalPath, `${studentsPortalPath}/*`], (_req, res) => {
      res
        .status(200)
        .type('html')
        .send(injectStudentsPortalMeta(readDistHtml()));
    });
    app.get('/', (_req, res) => {
      const html = readDistHtml();
      res
        .status(200)
        .type('html')
        .send(
          IS_STUDENTS_ONLY_DEPLOYMENT
            ? injectStudentsPortalMeta(html)
            : injectInstallmentsPortalMeta(html)
        );
    });
    app.use(express.static(DIST_DIR));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      const html = readDistHtml();
      res
        .status(200)
        .type('html')
        .send(
          IS_STUDENTS_ONLY_DEPLOYMENT
            ? injectStudentsPortalMeta(html)
            : injectInstallmentsPortalMeta(html)
        );
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    const sendDevHtml = async (
      req: Request,
      res: Response,
      next: NextFunction,
      injector: (html: string) => string
    ) => {
      try {
        const rawHtml = fs.readFileSync(
          path.resolve(__dirname, 'index.html'),
          'utf8'
        );
        const transformed = await vite.transformIndexHtml(
          req.originalUrl,
          rawHtml
        );
        res.status(200).type('html').send(injector(transformed));
      } catch (err) {
        next(err);
      }
    };

    app.get(adminPortalPath, (req, res, next) =>
      void sendDevHtml(
        req,
        res,
        next,
        IS_STUDENTS_ONLY_DEPLOYMENT
          ? injectStudentsOwnerPortalMeta
          : injectOwnerPortalMeta
      )
    );

    app.get(studentsOwnerPortalPath, (req, res, next) =>
      void sendDevHtml(req, res, next, injectStudentsOwnerPortalMeta)
    );

    app.get(
      [studentsPortalPath, `${studentsPortalPath}/*`],
      (req, res, next) =>
        void sendDevHtml(req, res, next, injectStudentsPortalMeta)
    );

    app.get('/', (req, res, next) =>
      void sendDevHtml(
        req,
        res,
        next,
        IS_STUDENTS_ONLY_DEPLOYMENT
          ? injectStudentsPortalMeta
          : injectInstallmentsPortalMeta
      )
    );

    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
