import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LocalPromptToolsAdapter } from '../../providers/v4/localPromptToolsAdapter';
import { ProviderError } from '../../providers/v4/errors';
import type { Message, ToolSchema } from '../../providers/v4/types';

function makeResponse(body: unknown, init: { status?: number } = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const baseOptions = {
  model: 'llama3.2',
  providerName: 'ollama',
};

const userMsg = (content: string): Message => ({ role: 'user', content });
const sysMsg = (content: string): Message => ({ role: 'system', content });

const tools: ToolSchema[] = [
  {
    name: 'get_time',
    description: 'returns current time',
    inputSchema: { type: 'object', properties: {} },
  },
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('LocalPromptToolsAdapter', () => {
  it('1. builds correct request body (no tools field, /api/chat, stream:false)', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: { role: 'assistant', content: 'hi' },
        prompt_eval_count: 5,
        eval_count: 2,
        done: true,
      }),
    );
    await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('hi')],
      tools: [],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/chat');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('llama3.2');
    expect(body.stream).toBe(false);
    expect(body.truncate).toBe(false);
    expect(body.shift).toBe(false);
    expect(body.tools).toBeUndefined();
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('propagates a streamed context error without emitting success or tools', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(JSON.stringify({
      error: 'the input length exceeds the context length', status: 400,
    }) + '\n'));
    const adapter = new LocalPromptToolsAdapter(baseOptions);
    const observed: unknown[] = [];
    const consume = async () => {
      for await (const event of adapter.callStream({ messages: [userMsg('hello')], tools })) {
        observed.push(event);
      }
    };
    await expect(consume()).rejects.toMatchObject({ retryable: false });
    expect(observed).toEqual([]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      stream: true, truncate: false, shift: false,
    });
  });


  it.each(['', '{"done":false,"message":{"content":"partial"}}\n', 'not-json\n', 'null\n'])(
    'rejects incomplete or malformed stream %j without successful termination', async (body) => {
      fetchMock.mockResolvedValueOnce(makeResponse(body));
      const events: string[] = [];
      const run = async () => {
        for await (const event of new LocalPromptToolsAdapter(baseOptions).callStream({
          messages: [userMsg('fixture')], tools,
        })) events.push(event.type);
      };
      await expect(run()).rejects.toBeInstanceOf(ProviderError);
      expect(events).not.toContain('done');
      expect(events).not.toContain('tool_call');
    },
  );

  it('accepts a complete NDJSON terminal frame without a line break', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse('{"done":false,"message":{"content":"OK"}}\n{"done":true}'));
    const events = [];
    for await (const event of new LocalPromptToolsAdapter(baseOptions).callStream({
      messages: [userMsg('fixture')], tools: [],
    })) events.push(event);
    expect(events.map(event => event.type)).toEqual(['delta', 'done']);
    expect(events.at(-1)).toMatchObject({ output: { content: 'OK', finishReason: 'stop' } });
  });

  it.each([{done: false, message: {content: 'partial'}}, {done: true}, null, {error: 'fixture error'}])(
    'rejects invalid non-streaming reply %j', async (body) => {
      fetchMock.mockResolvedValueOnce(makeResponse(body));
      await expect(new LocalPromptToolsAdapter(baseOptions).call({ messages: [userMsg('fixture')], tools: [] }))
        .rejects.toBeInstanceOf(ProviderError);
    },
  );

  it('2. tool catalog injected into system message when tools provided', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({ message: { role: 'assistant', content: 'ok' }, done: true }),
    );
    await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [sysMsg('be brief'), userMsg('hi')],
      tools,
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('be brief');
    expect(body.messages[0].content).toContain('<tool_call>');
    expect(body.messages[0].content).toContain('get_time');
  });

  it('3. synthetic system message inserted when none in conversation but tools present', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({ message: { role: 'assistant', content: 'ok' }, done: true }),
    );
    await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('hi')],
      tools,
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('get_time');
    expect(body.messages[1]).toEqual({ role: 'user', content: 'hi' });
  });

  it('4. parses single <tool_call> block', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: {
          role: 'assistant',
          content: 'thinking...\n<tool_call>{"name": "get_time", "arguments": {}}</tool_call>',
        },
        prompt_eval_count: 10,
        eval_count: 4,
        done: true,
      }),
    );
    const result = await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('what time?')],
      tools,
    });
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe('get_time');
    expect(result.toolCalls[0].arguments).toEqual({});
    expect(result.finishReason).toBe('tool_use');
    expect(result.content).toBe('thinking...');
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 4 });
  });

  it('5. parses multiple <tool_call> blocks in one response', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: {
          role: 'assistant',
          content:
            '<tool_call>{"name": "a", "arguments": {"x": 1}}</tool_call>\n' +
            '<tool_call>{"name": "b", "arguments": {"y": 2}}</tool_call>',
        },
        done: true,
      }),
    );
    const result = await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('q')],
      tools,
    });
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0].name).toBe('a');
    expect(result.toolCalls[0].arguments).toEqual({ x: 1 });
    expect(result.toolCalls[1].name).toBe('b');
    expect(result.toolCalls[1].arguments).toEqual({ y: 2 });
  });

  it('6. malformed JSON inside <tool_call> block warns + skips, does not throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: {
          role: 'assistant',
          content:
            '<tool_call>{"name": "ok", "arguments": {}}</tool_call>\n' +
            '<tool_call>{not json}</tool_call>',
        },
        done: true,
      }),
    );
    const result = await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('q')],
      tools,
    });
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe('ok');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('7. no <tool_call> tags → content-only stop', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: { role: 'assistant', content: 'just a plain reply' },
        done: true,
      }),
    );
    const result = await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('hi')],
      tools: [],
    });
    expect(result.content).toBe('just a plain reply');
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe('stop');
  });

  it('7b. preserves Ollama done_reason=length as an incomplete response', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: { role: 'assistant', content: 'partial reply' },
        done: true,
        done_reason: 'length',
      }),
    );
    const result = await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('continue')],
      tools: [],
    });
    expect(result.finishReason).toBe('length');
  });

  it('8. token usage maps prompt_eval_count → inputTokens, eval_count → outputTokens', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        message: { role: 'assistant', content: 'ok' },
        prompt_eval_count: 42,
        eval_count: 7,
        done: true,
      }),
    );
    const result = await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [userMsg('q')],
      tools: [],
    });
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 7 });
  });

  it('9. connection error → ProviderError with "Ollama not reachable"', async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const adapter = new LocalPromptToolsAdapter({ ...baseOptions, maxRetries: 0 });
    await expect(adapter.call({ messages: [userMsg('hi')], tools: [] })).rejects.toThrow(
      /Ollama not reachable/,
    );
  });

  it('10. tool replies wrapped in <tool_response> as user messages', async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse({ message: { role: 'assistant', content: 'done' }, done: true }),
    );
    await new LocalPromptToolsAdapter(baseOptions).call({
      messages: [
        userMsg('what time?'),
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc1', name: 'get_time', arguments: {} }],
        },
        { role: 'tool', toolCallId: 'tc1', content: '15:00' },
      ],
      tools: [],
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const last = body.messages[body.messages.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toContain('<tool_response id="tc1">');
    expect(last.content).toContain('15:00');
    // Assistant prior tool_call re-serialized
    const assistantMsg = body.messages[body.messages.length - 2];
    expect(assistantMsg.role).toBe('assistant');
    expect(assistantMsg.content).toContain('<tool_call>');
    expect(assistantMsg.content).toContain('get_time');
  });

  it('allows a cold model to return headers after two minutes, with a bounded deadline', async () => {
    vi.useFakeTimers();
    try {
      const reply = () => makeResponse({ message: { role: 'assistant', content: 'ready' }, done: true });
      fetchMock.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(reply()), 150_000)));
      const adapter = new LocalPromptToolsAdapter(baseOptions);
      const response = adapter.call({ messages: [userMsg('hi')], tools: [] });
      const completed = expect(response).resolves.toMatchObject({ content: 'ready' });
      await vi.advanceTimersByTimeAsync(150_000);
      await completed;

      fetchMock.mockImplementationOnce(() => new Promise(() => {}));
      const expired = expect(adapter.call({ messages: [userMsg('hi')], tools: [] })).rejects.toBeInstanceOf(ProviderError);
      await vi.advanceTimersByTimeAsync(240_000);
      await expired;
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a model memory limit without repeating the request or showing raw provider data', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ error: 'memory layout cannot be allocated PRIVATE_FIXTURE' }, { status: 500 }));
    const adapter = new LocalPromptToolsAdapter({ ...baseOptions, maxRetries: 1 });
    const failure = await adapter.call({ messages: [userMsg('hi')], tools: [] }).catch((error: ProviderError) => error);
    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).message).toMatch(/available RAM or GPU memory is insufficient/);
    expect((failure as ProviderError).message).not.toContain('PRIVATE_FIXTURE');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('11. timeout throws ProviderError (wrapping abort)', async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const adapter = new LocalPromptToolsAdapter({
      ...baseOptions,
      timeoutMs: 10,
      maxRetries: 0,
    });
    await expect(adapter.call({ messages: [userMsg('hi')], tools: [] })).rejects.toBeInstanceOf(
      ProviderError,
    );
  });
});
