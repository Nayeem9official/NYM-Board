/**
 * Test-only Worker entrypoint for offline `workerd` runtime tests (`tests/runtime/wrangler.test.toml`).
 * Re-exports the real production `SignalingRoom` Durable Object and delegates every request
 * to `worker/signaling.js`.
 *
 * When the test harness passes `X-Test-Mock-Ai: 1`, a deterministic local `env.AI` mock is
 * injected so `POST /api/generate-diagram` can be verified end-to-end inside `workerd`
 * with zero external network calls. All other requests see the real unbound `env`,
 * exercising the genuine HTTP 503 fallback when Workers AI is not configured.
 */
import productionWorker, { SignalingRoom } from '../../worker/signaling.js';

export { SignalingRoom };

function createMockAiBinding() {
  return {
    async run(model, input) {
      const promptText = String(
        input?.messages?.find((msg) => msg?.role === 'user')?.content || '',
      ).trim();
      if (!model || !promptText) {
        throw new Error('Mock AI binding received invalid input.');
      }
      return {
        response: [
          '```mermaid',
          'flowchart LR',
          '  Client[Client] --> Worker[Cloudflare Worker]',
          '  Worker --> DO[Durable Object]',
          '```',
        ].join('\n'),
      };
    },
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.headers.get('X-Test-Mock-Ai') === '1') {
      const envWithMockAi = {
        ...env,
        AI: createMockAiBinding(),
      };
      return productionWorker.fetch(request, envWithMockAi, ctx);
    }
    return productionWorker.fetch(request, env, ctx);
  },
};
