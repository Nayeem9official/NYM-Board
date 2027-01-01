import { describe, expect, it, vi } from 'vitest';
import {
  MAX_MERMAID_EDGES,
  MAX_MERMAID_INPUT_CHARS,
  MAX_MERMAID_NODES,
  extractMermaidFromAiResponse,
  mermaidToBoardObjects,
  parseMermaidFlowchart,
} from '../../src/templates/mermaid-importer.js';
import { OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { validateBoardObject } from '../../src/utils/validation.js';
import { getObjectBounds } from '../../src/objects/object-geometry.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { RoomApiClient } from '../../src/networking/room-api-client.js';
import workerEntry, { handleGenerateDiagram, validateAiPrompt } from '../../worker/signaling.js';
import {
  AI_MAX_TOKENS,
  AI_MODEL_NAME,
  AI_RATE_LIMIT_MAX,
  MAX_AI_PROMPT_LENGTH,
  MAX_AI_REQUEST_BYTES,
} from '../../worker/constants.js';

describe('Mermaid flowchart parser and layout engine', () => {
  it('strips markdown code fences and prose wrapper from AI responses', () => {
    const raw = [
      'Sure, here is your architecture diagram:',
      '```mermaid',
      'flowchart LR',
      '  A[Client] --> B[API Gateway]',
      '```',
      'Let me know if you want changes.',
    ].join('\n');

    expect(extractMermaidFromAiResponse(raw)).toBe('flowchart LR\n  A[Client] --> B[API Gateway]');

    const unfenced = 'Here you go:\ngraph TD\n  Start((Begin)) --> End((Done))';
    expect(extractMermaidFromAiResponse(unfenced)).toBe('graph TD\n  Start((Begin)) --> End((Done))');
  });

  it('parses directions, node shapes, quoted labels, chained edges, and skips comments/directives', () => {
    const source = `
      %% Architecture comment
      flowchart LR
      subgraph Backend
      A[Client] -->|"HTTPS"| B("API<br/>Gateway") -- "Auth" --> C{Valid?}
      C -->|Yes| D((Service))
      C -.->|No| E[Error]
      D ==> F[[Store]]
      F --- G{{Audit}}
      end
      style A fill:#fff
      classDef primary stroke:#000
      click A "https://example.com"
    `;

    const parsed = parseMermaidFlowchart(source);
    expect(parsed.direction).toBe('LR');
    expect(parsed.warnings).toEqual([]);

    const byId = new Map(parsed.nodes.map((n) => [n.id, n]));
    expect(byId.get('A')).toEqual({ id: 'A', label: 'Client', shape: 'rect' });
    expect(byId.get('B')).toEqual({ id: 'B', label: 'API\nGateway', shape: 'ellipse' });
    expect(byId.get('C')).toEqual({ id: 'C', label: 'Valid?', shape: 'diamond' });
    expect(byId.get('D')).toEqual({ id: 'D', label: 'Service', shape: 'ellipse' });
    expect(byId.get('E')).toEqual({ id: 'E', label: 'Error', shape: 'rect' });
    expect(byId.get('F')).toEqual({ id: 'F', label: 'Store', shape: 'rect' });
    expect(byId.get('G')).toEqual({ id: 'G', label: 'Audit', shape: 'diamond' });

    expect(parsed.edges).toEqual([
      { from: 'A', to: 'B', label: 'HTTPS', kind: 'arrow' },
      { from: 'B', to: 'C', label: 'Auth', kind: 'arrow' },
      { from: 'C', to: 'D', label: 'Yes', kind: 'arrow' },
      { from: 'C', to: 'E', label: 'No', kind: 'arrow' },
      { from: 'D', to: 'F', label: '', kind: 'arrow' },
      { from: 'F', to: 'G', label: '', kind: 'line' },
    ]);
  });

  it('normalizes TB to TD and supports RL and BT directions', () => {
    expect(parseMermaidFlowchart('graph TB\n A --> B').direction).toBe('TD');
    expect(parseMermaidFlowchart('flowchart RL\n A --> B').direction).toBe('RL');
    expect(parseMermaidFlowchart('flowchart BT\n A --> B').direction).toBe('BT');
  });

  it('warns cleanly on empty or oversized input and caps nodes and edges', () => {
    const empty = parseMermaidFlowchart('   ');
    expect(empty.nodes).toEqual([]);
    expect(empty.warnings.length).toBeGreaterThan(0);

    const oversized = parseMermaidFlowchart(`graph TD\n${'A --> B\n'.repeat(MAX_MERMAID_INPUT_CHARS)}`);
    expect(oversized.nodes).toEqual([]);
    expect(oversized.warnings[0]).toContain('exceeds');

    const manyNodesLines = ['flowchart TD'];
    for (let i = 0; i < MAX_MERMAID_NODES + 15; i += 1) {
      manyNodesLines.push(`N${i}[Node ${i}]`);
    }
    const cappedNodes = parseMermaidFlowchart(manyNodesLines.join('\n'));
    expect(cappedNodes.nodes.length).toBe(MAX_MERMAID_NODES);
    expect(cappedNodes.warnings.some((w) => w.includes('Maximum node limit'))).toBe(true);

    const manyEdgesLines = ['flowchart TD'];
    for (let i = 0; i < MAX_MERMAID_EDGES + 20; i += 1) {
      manyEdgesLines.push(`A${i % 20} --> A${(i + 1) % 20}`);
    }
    const cappedEdges = parseMermaidFlowchart(manyEdgesLines.join('\n'));
    expect(cappedEdges.edges.length).toBe(MAX_MERMAID_EDGES);
    expect(cappedEdges.warnings.some((w) => w.includes('Maximum edge limit'))).toBe(true);
  });

  it('creates schema-valid, viewport-centered objects with native diamonds, embedded labels, and elbow connectors', () => {
    const source = `
      flowchart TD
      A[Start] --> B{Check}
      B -->|OK| C((Done))
    `;
    const result = mermaidToBoardObjects(source, { centerX: 400, centerY: -200 });
    // 3 native labeled shapes + 2 elbow arrows + 1 edge label ("OK")
    expect(result.objects.length).toBe(6);

    const ids = new Set(result.objects.map((o) => o.id));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const obj of result.objects) {
      expect(validateBoardObject(obj).valid).toBe(true);
      const b = getObjectBounds(obj);
      if (b) {
        minX = Math.min(minX, b.minX);
        minY = Math.min(minY, b.minY);
        maxX = Math.max(maxX, b.maxX);
        maxY = Math.max(maxY, b.maxY);
      }
    }

    expect(Math.abs((minX + maxX) / 2 - 400)).toBeLessThan(8);
    expect(Math.abs((minY + maxY) / 2 - -200)).toBeLessThan(8);

    const shapes = result.objects.filter(
      (o) =>
        o.type === OBJECT_TYPES.RECT ||
        o.type === OBJECT_TYPES.ELLIPSE ||
        o.type === OBJECT_TYPES.DIAMOND,
    );
    expect(shapes.length).toBe(3);
    const diamond = shapes.find((s) => s.type === OBJECT_TYPES.DIAMOND);
    expect(diamond).toBeTruthy();
    expect(diamond.rotation).toBe(0);
    expect(diamond.text).toBe('Check');
    expect(shapes.find((s) => s.type === OBJECT_TYPES.RECT)?.text).toBe('Start');
    expect(shapes.find((s) => s.type === OBJECT_TYPES.ELLIPSE)?.text).toBe('Done');

    // Top-down ordering: Start above Check above Done
    const sortedByY = [...shapes].sort((a, b) => a.y - b.y);
    expect(sortedByY[0].y).toBeLessThan(sortedByY[1].y);
    expect(sortedByY[1].y).toBeLessThan(sortedByY[2].y);

    const arrows = result.objects.filter((o) => o.type === OBJECT_TYPES.ARROW);
    expect(arrows.length).toBe(2);
    for (const arrow of arrows) {
      expect(arrow.routing).toBe('elbow');
      expect(ids.has(arrow.startAnchor.objectId)).toBe(true);
      expect(ids.has(arrow.endAnchor.objectId)).toBe(true);
    }

    // Also verifies horizontal layout direction ordering
    const lr = mermaidToBoardObjects('flowchart LR\nA[One] --> B[Two] --> C[Three]');
    const lrShapes = lr.objects.filter((o) => o.type === OBJECT_TYPES.RECT);
    expect(lrShapes[0].x).toBeLessThan(lrShapes[1].x);
    expect(lrShapes[1].x).toBeLessThan(lrShapes[2].x);
  });

  it('handles cyclic graphs without hanging and commits into DocStore as a single undo step', () => {
    const cyclic = 'flowchart LR\nA[Alpha] --> B[Beta]\nB --> C[Gamma]\nC --> A';
    const result = mermaidToBoardObjects(cyclic, { centerX: 0, centerY: 0 });
    expect(result.objects.length).toBeGreaterThan(0);

    const store = new DocStore();
    store.addObjects(result.objects);
    expect(store.getAllObjects().length).toBe(result.objects.length);

    store.undo();
    expect(store.getAllObjects().length).toBe(0);

    store.redo();
    expect(store.getAllObjects().length).toBe(result.objects.length);
  });
});

describe('Workers AI /api/generate-diagram validation and endpoint', () => {
  const allowedOrigin = 'https://nym-board.pages.dev';

  it('validates prompt payloads and strips control characters', () => {
    expect(validateAiPrompt(null).valid).toBe(false);
    expect(validateAiPrompt([]).valid).toBe(false);
    expect(validateAiPrompt({ prompt: 42 }).valid).toBe(false);
    expect(validateAiPrompt({ prompt: '   ' }).valid).toBe(false);
    expect(validateAiPrompt({ prompt: 'x'.repeat(MAX_AI_PROMPT_LENGTH + 1) }).valid).toBe(false);

    const clean = validateAiPrompt({ prompt: '  Auth\u0007flow\u0000diagram  ' });
    expect(clean.valid).toBe(true);
    expect(clean.prompt).toBe('Auth flow diagram');
  });

  it('enforces method, content-type, payload size, JSON validity, and AI binding presence', async () => {
    const getRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', { method: 'GET' }),
      {},
    );
    expect(getRes.status).toBe(405);

    const textRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'hello',
      }),
      {},
    );
    expect(textRes.status).toBe(415);

    const bigRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '😀'.repeat(Math.ceil(MAX_AI_REQUEST_BYTES / 3)) }),
      }),
      {},
    );
    expect(bigRes.status).toBe(413);

    const badJsonRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      }),
      {},
    );
    expect(badJsonRes.status).toBe(400);

    const emptyPromptRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '' }),
      }),
      {},
    );
    expect(emptyPromptRes.status).toBe(400);

    const noBindingRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Simple login flow' }),
      }),
      {},
    );
    expect(noBindingRes.status).toBe(503);
    expect(noBindingRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('calls env.AI.run, strips fences, returns Mermaid JSON, and handles invalid AI outputs', async () => {
    const aiRun = vi.fn().mockResolvedValue({
      response: 'Here is the diagram:\n```mermaid\nflowchart TD\n  A[User] --> B[App]\n```',
    });

    const okRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'User connects to app' }),
      }),
      { AI: { run: aiRun } },
      { 'Access-Control-Allow-Origin': allowedOrigin, Vary: 'Origin' },
    );

    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
    expect(okRes.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(aiRun).toHaveBeenCalledWith(
      AI_MODEL_NAME,
      expect.objectContaining({
        max_tokens: AI_MAX_TOKENS,
        temperature: 0.2,
      }),
    );
    expect(AI_MAX_TOKENS).toBeLessThanOrEqual(350);

    const data = await okRes.json();
    expect(data).toEqual({
      ok: true,
      model: AI_MODEL_NAME,
      mermaid: 'flowchart TD\n  A[User] --> B[App]',
    });

    const invalidOutRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Write a poem' }),
      }),
      { AI: { run: vi.fn().mockResolvedValue({ response: 'Roses are red' }) } },
    );
    expect(invalidOutRes.status).toBe(502);

    const throwRes = await handleGenerateDiagram(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Cause error' }),
      }),
      { AI: { run: vi.fn().mockRejectedValue(new Error('internal boom')) } },
    );
    expect(throwRes.status).toBe(502);
    const errPayload = await throwRes.json();
    expect(errPayload.error).not.toContain('internal boom');
  });

  it('enforces exact-origin CORS, preflight OPTIONS, and per-IP rate limiting in Worker router', async () => {
    const env = {
      ALLOWED_ORIGINS: allowedOrigin,
      AI: {
        run: vi.fn().mockResolvedValue({ response: 'flowchart LR\n  A[In] --> B[Out]' }),
      },
    };

    const blocked = await workerEntry.fetch(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'CF-Connecting-IP': '198.51.100.1',
        },
        body: JSON.stringify({ prompt: 'Test flow' }),
      }),
      env,
    );
    expect(blocked.status).toBe(403);

    const preflight = await workerEntry.fetch(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'OPTIONS',
        headers: { Origin: allowedOrigin },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).not.toBe('*');

    const ip = '203.0.113.77';
    let lastStatus = 0;
    for (let i = 0; i < AI_RATE_LIMIT_MAX; i += 1) {
      const res = await workerEntry.fetch(
        new Request('https://worker.test/api/generate-diagram', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: allowedOrigin,
            'CF-Connecting-IP': ip,
          },
          body: JSON.stringify({ prompt: `Flow ${i}` }),
        }),
        env,
      );
      lastStatus = res.status;
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
    }
    expect(lastStatus).toBe(200);

    const limited = await workerEntry.fetch(
      new Request('https://worker.test/api/generate-diagram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: allowedOrigin,
          'CF-Connecting-IP': ip,
        },
        body: JSON.stringify({ prompt: 'One too many' }),
      }),
      env,
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(limited.headers.get('Access-Control-Allow-Origin')).toBe(allowedOrigin);
  });

  it('RoomApiClient.generateDiagram sends strictly { prompt } with zero board or key metadata', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        model: AI_MODEL_NAME,
        mermaid: 'flowchart TD\nA[Start] --> B[End]',
      }),
    });

    const client = new RoomApiClient({
      signalingUrl: 'wss://nym-board-signaling.example.workers.dev/ws',
      fetchImpl,
    });

    const result = await client.generateDiagram({
      prompt: 'Simple onboarding flow',
    });

    expect(result.mermaid).toContain('flowchart TD');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://nym-board-signaling.example.workers.dev/api/generate-diagram');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ prompt: 'Simple onboarding flow' });

    await expect(client.generateDiagram({ prompt: '   ' })).rejects.toThrow();
  });
});
