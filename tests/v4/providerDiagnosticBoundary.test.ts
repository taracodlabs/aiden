
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatCompletionsAdapter } from '../../providers/v4/chatCompletionsAdapter';
import { ProviderError } from '../../providers/v4/errors';

const key = 'RF52-FIXTURE-KEY-M3R9';
const extra = 'RF52-ADDITIONAL-CREDENTIAL';
const request = { messages: [{ role: 'user' as const, content: 'synthetic' }], tools: [] };
const adapter = () => new ChatCompletionsAdapter({
  baseUrl: 'http://127.0.0.1:12345/v1', model: 'fixture', providerName: 'groq',
  apiKey: key, extraHeaders: { 'X-API-Key': extra }, maxRetries: 0,
});
const drain = async () => {
  for await (const event of adapter().callStream(request)) expect(event.type).not.toBe('done');
};
function assertClean(error: unknown) {
  expect(error).toBeInstanceOf(ProviderError);
  const failure = error as ProviderError;
  const diagnostics = [failure.message, failure.stack, JSON.stringify(failure), JSON.stringify(failure.raw)].join('\n');
  expect(diagnostics).not.toContain(key);
  expect(diagnostics).not.toContain(extra);
}
afterEach(() => vi.unstubAllGlobals());
describe('provider completion and diagnostic boundaries', () => {
  it.each([401, 403])('sanitizes HTTP %s diagnostics before exposing them', async status => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'Invalid credential ' + key,
        details: [{ cause: extra }], headers: { authorization: 'Bearer ' + key }, request_id: 'fixture-id' },
    }), { status })));
    const error = await adapter().call(request).catch((e: unknown) => e);
    assertClean(error);
    expect(error).toMatchObject({ statusCode: status, raw: { error: { request_id: 'fixture-id' } } });
    expect((error as Error).message).toContain('Invalid credential');
  });

  it('sanitizes a streaming error frame', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      'data: ' + JSON.stringify({ error: { message: key, cause: extra } }) + '\n\n',
    )));
    await expect(drain()).rejects.toSatisfy((error: unknown) => { assertClean(error); return true; });
  });

  it('sanitizes a thrown transport error and its nested cause', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(key, { cause: new Error(extra) })));
    await expect(adapter().call(request)).rejects.toSatisfy((error: unknown) => { assertClean(error); return true; });
  });

  it('rejects a compatible stream that closes with only a partial choice', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
    )));
    await expect(drain()).rejects.toThrow('terminal choice');
  });
});

