import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOCAL_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function resolveConfiguredWorkerOrigins() {
  const raw = (process.env.VITE_SIGNALING_URL || '').trim();
  if (!raw) return [];
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'https:') {
      return [];
    }
    const wsOrigin = `wss://${parsed.host}`;
    const httpsOrigin = `https://${parsed.host}`;
    return [wsOrigin, httpsOrigin];
  } catch {
    return [];
  }
}

export default defineConfig({
  // Relative base ensures built assets resolve cleanly on GitHub Pages subpaths.
  base: './',
  build: {
    // Prevent small SVGs (e.g. brand logo) from being inlined as data: URIs so CSP img-src 'self' holds strictly.
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-yjs',
              test: /node_modules[\\/](yjs|lib0)[\\/]/,
            },
            {
              name: 'collab-webrtc',
              test: /src[\\/](networking[\\/](webrtc-manager|signaling-client|ice-config|room-api-client|broadcast-transport)|collaboration[\\/](collab-session|peer-security))\.js$/,
            },
          ],
        },
      },
    },
  },
  plugins: [
    {
      name: 'dev-only-localhost-csp-connect-src',
      apply: 'serve',
      transformIndexHtml(html) {
        return html.replace(
          "connect-src 'self' wss://nym-board-signaling.nym-tech.workers.dev https://nym-board-signaling.nym-tech.workers.dev;",
          "connect-src 'self' wss://nym-board-signaling.nym-tech.workers.dev https://nym-board-signaling.nym-tech.workers.dev ws://localhost:* http://localhost:* ws://127.0.0.1:* http://127.0.0.1:*;",
        );
      },
    },
    {
      name: 'build-env-signaling-csp-origin',
      apply: 'build',
      transformIndexHtml(html) {
        const extraOrigins = resolveConfiguredWorkerOrigins().filter(
          (origin) =>
            origin !== 'wss://nym-board-signaling.nym-tech.workers.dev' &&
            origin !== 'https://nym-board-signaling.nym-tech.workers.dev',
        );
        if (extraOrigins.length === 0) {
          return html;
        }
        return html.replace(
          "connect-src 'self' wss://nym-board-signaling.nym-tech.workers.dev https://nym-board-signaling.nym-tech.workers.dev;",
          `connect-src 'self' wss://nym-board-signaling.nym-tech.workers.dev https://nym-board-signaling.nym-tech.workers.dev ${extraOrigins.join(' ')};`,
        );
      },
    },
    {
      name: 'copy-unbundled-src-assets',
      apply: 'build',
      closeBundle(error) {
        if (error) {
          return;
        }
        const distDir = path.resolve(__dirname, 'dist');
        const srcAssets = path.resolve(__dirname, 'src/assets');
        const distAssets = path.resolve(distDir, 'src/assets');
        if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
          fs.cpSync(srcAssets, distAssets, { recursive: true, force: true });
        }
        const distSwPath = path.resolve(distDir, 'sw.js');
        if (fs.existsSync(distSwPath)) {
          const buildStamp = Date.now().toString(36);
          const swContent = fs.readFileSync(distSwPath, 'utf8');
          const stamped = swContent.replace(
            /const CACHE_VERSION = '[^']*';/,
            `const CACHE_VERSION = 'b-${buildStamp}';`,
          );
          if (stamped !== swContent) {
            fs.writeFileSync(distSwPath, stamped, 'utf8');
          }
        }
      },
    },
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  server: {
    port: 3000,
    host: '0.0.0.0',
    headers: LOCAL_SECURITY_HEADERS,
    // HMR is disabled in AI Studio via DISABLE_HMR env var.
    hmr: process.env.DISABLE_HMR !== 'true',
    watch: process.env.DISABLE_HMR === 'true' ? null : {},
  },
  preview: {
    headers: LOCAL_SECURITY_HEADERS,
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.js'],
  },
});
