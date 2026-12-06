import { describe, expect, it, vi } from 'vitest';
import { ModelRouter } from '../../../core/modelRouter';

describe('legacy model inventory', () => {
  it('lists only exact installed tags from bounded loopback inventory', async () => {
    const router = new ModelRouter();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      models: [{ name: 'llama3.2:3b' }, { name: 'qwen2.5-coder:99b' }],
    }));
    expect(router.listInstalled()).toEqual([]);
    expect(await router.syncWithOllama(fetch)).toBe('available');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:11434/api/tags', expect.objectContaining({
      redirect: 'error',
      signal: expect.any(AbortSignal),
    }));
    expect(router.listInstalled().map(model => model.ollamaTag)).toEqual(['llama3.2:3b']);
  });

  it('separates an empty service from an unavailable service', async () => {
    const router = new ModelRouter();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ models: [] }))
      .mockRejectedValueOnce(new TypeError('fixture disconnected'));
    expect(await router.syncWithOllama(fetch)).toBe('no_models');
    expect(await router.syncWithOllama(fetch)).toBe('unavailable');
    expect(router.listInstalled()).toEqual([]);
  });
});
