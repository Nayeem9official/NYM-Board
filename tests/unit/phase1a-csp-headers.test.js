import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import worker from '../../worker/signaling.js';
import { WORKER_SECURITY_HEADERS } from '../../worker/constants.js';

const ROOT = process.cwd();

describe('NYM Board — CSP Hardening, Style Hygiene, Worker Headers & CI Verification', () => {
  it('hardens index.html CSP and referrer policy without unsafe-inline, *.workers.dev, or localhost', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    expect(html).toContain('<meta name="referrer" content="no-referrer"');

    const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch[1];

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain('wss://nym-board-signaling.nym-tech.workers.dev');
    expect(csp).toContain('https://nym-board-signaling.nym-tech.workers.dev');

    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain('*.workers.dev');
    expect(csp).not.toContain('localhost');
    expect(csp).not.toContain('127.0.0.1');
    expect(csp).not.toContain('data:');
    expect(csp).not.toContain('blob:');
    // frame-ancestors is ignored inside <meta> CSP per spec; must not create false security assertions there.
    expect(csp).not.toContain('frame-ancestors');
  });

  it('removes inline style attributes and unsafe dynamic styling from renderer, controller, shell, and main', () => {
    const renderer = fs.readFileSync(path.join(ROOT, 'src/canvas/canvas-renderer.js'), 'utf8');
    expect(renderer).not.toMatch(/\.style\./);

    const controller = fs.readFileSync(path.join(ROOT, 'src/tools/interaction-controller.js'), 'utf8');
    expect(controller).not.toMatch(/\.style\./);
    expect(controller).toContain('this._setCursor');

    const shell = fs.readFileSync(path.join(ROOT, 'src/ui/workspace-shell.js'), 'utf8');
    expect(shell).not.toMatch(/\bstyle\s*:/);
    expect(shell).not.toMatch(/setAttribute\s*\(\s*['"]style['"]/);
    expect(shell).not.toMatch(/\.style\./);

    const main = fs.readFileSync(path.join(ROOT, 'src/app/main.js'), 'utf8');
    expect(main).not.toContain('editor.style.backgroundColor');
    expect(main).not.toContain('editor.style.color');
    expect(main).not.toContain('editor.style.fontWeight');
    expect(main).not.toContain('editor.style.padding');
    expect(main).toContain('editor.dataset.fillColor');
    expect(main).toContain('editor.dataset.strokeColor');
  });

  it('emits strict HTTP security response headers on Cloudflare Worker HTTP responses', async () => {
    const responses = [
      await worker.fetch(new Request('https://nym-board-signaling.nym-tech.workers.dev/health'), {}),
      await worker.fetch(new Request('https://nym-board-signaling.nym-tech.workers.dev/api/auth/pubkey'), {}),
      await worker.fetch(new Request('https://nym-board-signaling.nym-tech.workers.dev/unknown'), {}),
      await worker.fetch(
        new Request('https://nym-board-signaling.nym-tech.workers.dev/ws?room=room123&peerId=peer_1', {
          headers: { Origin: 'https://evil.example' },
        }),
        { ALLOWED_ORIGINS: 'https://nayeem9official.github.io' },
      ),
      await worker.fetch(
        new Request('https://nym-board-signaling.nym-tech.workers.dev/ws?room=ab&peerId=peer_1', {
          headers: { Origin: 'https://nayeem9official.github.io' },
        }),
        { ALLOWED_ORIGINS: 'https://nayeem9official.github.io' },
      ),
    ];

    for (const res of responses) {
      for (const [header, expected] of Object.entries(WORKER_SECURITY_HEADERS)) {
        expect(res.headers.get(header)).toBe(expected);
      }
    }
  });

  it('configures standard x86_64 GitHub Actions CI running cloudflare-do-runtime.mjs fail-closed', () => {
    const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/ci-security.yml'), 'utf8');
    expect(workflow).toContain('runs-on: ubuntu-latest');
    expect(workflow).toContain('node tests/runtime/cloudflare-do-runtime.mjs');
    expect(workflow).not.toContain('continue-on-error: true');
    expect(workflow).not.toMatch(/cloudflare-do-runtime\.mjs.*\|\|\s*true/);
  });
});
