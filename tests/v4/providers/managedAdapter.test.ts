import { describe, expect, it, vi } from 'vitest';
import { ManagedProviderAdapter, type ManagedRouteBinding } from '../../../providers/v4/managedAdapter';
import type { ProviderCallInput } from '../../../providers/v4/types';

const route: ManagedRouteBinding = {
  id: 'fixture-route', supplier: 'fixture-supplier', model: 'fixture-model', profile: 'fixture',
  effort: null, pricingVersion: 'fixture-v1', maxOutputTokens: 16, qualification: 'test_fixture',
};
const input: ProviderCallInput = {
  messages: [{ role: 'user', content: 'Summarize the fixture.' }],
  tools: [{ name: 'summarize', description: 'Return the local fixture summary.', inputSchema: { type: 'object', properties: {} } }],
};
const toolCall = { id: 'summary-call', name: 'summarize', arguments: {} };
const receipt = { type: 'usage', state: 'settled', usage: { units: 1, inputTokens: 2, outputTokens: 3 } };

function fixture(acceptIdentity = true) {
  let wire: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const respond = (event: object) => {
    if (!wire) throw new Error('Test stream has not started');
    wire.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
  };
  const transport = vi.fn<typeof fetch>(async (_url, options) => {
    const request = JSON.parse(String(options?.body));
    return new Response(new ReadableStream({
      start(controller) {
        wire = controller;
        respond({
          type: 'identity', mode: 'test', callId: acceptIdentity ? request.callId : 'wrong-call',
          supplier: route.supplier, model: route.model, profile: route.profile, effort: route.effort,
          pricingVersion: route.pricingVersion,
        });
        respond({ type: 'text', text: 'Fixture text' });
        respond({ type: 'tool_call', toolCall });
      },
    }), { headers: { 'content-type': 'application/x-ndjson' } });
  });
  const adapter = new ManagedProviderAdapter({
    origin: 'https://fixture.example', route, taskId: () => 'fixture-job',
    credential: async () => 'x'.repeat(43), fetch: transport,
  });
  return { adapter, transport, respond, close: () => wire?.close() };
}

describe('Managed provider TEST transport', () => {
  it('holds tool calls until settled usage and end of stream', async () => {
    const test = fixture();
    const stream = test.adapter.callStream(input);
    expect((await stream.next()).value).toEqual({ type: 'delta', content: 'Fixture text' });
    const next = stream.next();
    let delivered = false;
    void next.then(() => { delivered = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(delivered).toBe(false);
    test.respond(receipt);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(delivered).toBe(false);
    test.close();
    expect((await next).value).toEqual({ type: 'tool_call', toolCall });
    expect((await stream.next()).value).toMatchObject({
      type: 'done', output: { finishReason: 'tool_use', toolCalls: [toolCall], usage: { inputTokens: 2, outputTokens: 3 } },
    });
    await stream.next();
    expect(test.transport).toHaveBeenCalledOnce();
    expect(test.transport.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', credentials: 'omit' });
  });

  it('never releases a pending tool call when usage settlement is absent', async () => {
    const test = fixture();
    const stream = test.adapter.callStream(input);
    expect((await stream.next()).value).toMatchObject({ type: 'delta' });
    test.close();
    await expect(stream.next()).rejects.toThrow('Managed request did not complete');
    expect(test.transport).toHaveBeenCalledOnce();
  });

  it('rejects a mismatched call before emitting content or tool calls', async () => {
    const test = fixture(false);
    await expect(test.adapter.callStream(input).next()).rejects.toThrow('Managed request did not complete');
    expect(test.transport).toHaveBeenCalledOnce();
  });
});
