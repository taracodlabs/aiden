/** Copyright (c) 2026 Shiva Deore (Taracod). AGPL-3.0. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeResolver } from '../../../providers/v4/runtimeResolver';
import { selectReasoningProfile } from '../../../dashboard-next/lib/reasoningProfiles';

const providerId = 'chatgpt-plus';
const modelId = 'gpt-5.4-mini';
const input = { messages: [{ role: 'user' as const, content: 'Synthetic reasoning request' }], tools: [], maxTokens: 16 };

function captureRequest() {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({
      id: 'fixture-response',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixture response' }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { headers: { 'content-type': 'application/json' } });
  }));
  return requests;
}

function resolveOptions() {
  return { providerId, modelId, apiKeyOverride: 'synthetic-fixture', baseUrlOverride: 'https://reasoning-fixture.invalid/v1' };
}

afterEach(() => vi.unstubAllGlobals());

describe('reasoning options on the actual Responses request', () => {
  it.each([['fast', 'low'], ['thinking', 'high']] as const)('serializes %s without replacing the model or route', async (profile, expected) => {
    const requests = captureRequest();
    const selection = selectReasoningProfile(providerId, modelId, profile, ['low', 'high']);
    const adapter = await new RuntimeResolver().resolve({
      ...resolveOptions(), reasoningEffort: selection.reasoningEffort,
    });
    await adapter.call(input);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: 'https://reasoning-fixture.invalid/v1/responses',
      body: { model: modelId, reasoning: { effort: expected } },
    });
  });

  it('omits the option for an admitted provider default even when settings change', async () => {
    const requests = captureRequest();
    const saved = new Map([['model.provider', providerId], ['model.modelId', modelId], ['model.reasoningEffort', 'high']]);
    const config = { get: (key: string) => saved.get(key) };
    const resolver = new RuntimeResolver();
    await (await resolver.resolve({ ...resolveOptions(), config })).call(input);
    await (await resolver.resolve({ ...resolveOptions(), config, reasoningEffort: null })).call(input);
    expect(requests[0]?.body.reasoning).toEqual({ effort: 'high' });
    expect(requests[1]?.body).not.toHaveProperty('reasoning');
  });
});
