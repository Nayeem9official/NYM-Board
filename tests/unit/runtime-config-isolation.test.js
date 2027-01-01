import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import runtimeEntryWorker, { SignalingRoom as EntrySignalingRoom } from '../runtime/runtime-worker-entry.mjs';
import { SignalingRoom as ProdSignalingRoom } from '../../worker/signaling.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const TEST_ORIGIN = 'https://nayeem9official.github.io';

describe('Offline workerd runtime config isolation', () => {
  it('keeps production [ai] binding intact in worker/wrangler.toml', () => {
    const prodConfig = readFileSync(path.join(ROOT, 'worker/wrangler.toml'), 'utf8');
    expect(prodConfig).toMatch(/^\[ai\]\s*\nbinding = "AI"/m);
    expect(prodConfig).toMatch(/^\[env\.dev\.ai\]\s*\nbinding = "AI"/m);
  });

  it('omits remote [ai] bindings in tests/runtime/wrangler.test.toml and points runtime test at it', () => {
    const testConfig = readFileSync(path.join(ROOT, 'tests/runtime/wrangler.test.toml'), 'utf8');
    expect(testConfig).not.toMatch(/^\s*\[ai\]/m);
    expect(testConfig).not.toMatch(/^\s*\[.*\.ai\]/m);
    expect(testConfig).toMatch(/main = "runtime-worker-entry\.mjs"/);
    expect(testConfig).toMatch(/name = "SIGNALING_ROOM", class_name = "SignalingRoom"/);
    expect(testConfig).toMatch(/^new_sqlite_classes = \["SignalingRoom"\]$/m);
    expect(testConfig).toMatch(
      /^ALLOWED_ORIGINS = "https:\/\/nym-board\.pages\.dev,https:\/\/nayeem9official\.github\.io"$/m,
    );

    const runner = readFileSync(path.join(ROOT, 'tests/runtime/cloudflare-do-runtime.mjs'), 'utf8');
    expect(runner).toContain("tests/runtime/wrangler.test.toml");
    expect(runner).not.toContain("worker/wrangler.toml");
    expect(runner).toContain('remote: false');
  });

  it('runtime-worker-entry re-exports SignalingRoom and handles both unbound 503 and mocked env.AI 200', async () => {
    expect(EntrySignalingRoom).toBe(ProdSignalingRoom);

    const baseEnv = { ALLOWED_ORIGINS: TEST_ORIGIN };

    // Unbound env.AI returns clean 503
    const unboundRes = await runtimeEntryWorker.fetch(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Client to Worker to DO' }),
      }),
      baseEnv,
      {},
    );
    expect(unboundRes.status).toBe(503);
    expect(unboundRes.headers.get('Access-Control-Allow-Origin')).toBe(TEST_ORIGIN);
    const unboundJson = await unboundRes.json();
    expect(unboundJson.error).toMatch(/not configured/i);

    // Opt-in test mock header injects local env.AI and returns cleaned Mermaid flowchart
    const mockRes = await runtimeEntryWorker.fetch(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: {
          Origin: TEST_ORIGIN,
          'Content-Type': 'application/json',
          'X-Test-Mock-Ai': '1',
        },
        body: JSON.stringify({ prompt: 'Client to Worker to DO' }),
      }),
      baseEnv,
      {},
    );
    expect(mockRes.status).toBe(200);
    expect(mockRes.headers.get('Access-Control-Allow-Origin')).toBe(TEST_ORIGIN);
    const mockJson = await mockRes.json();
    expect(mockJson.ok).toBe(true);
    expect(mockJson.mermaid).toMatch(/^flowchart LR\n/);
    expect(mockJson.mermaid).not.toContain('```');
  });
});
