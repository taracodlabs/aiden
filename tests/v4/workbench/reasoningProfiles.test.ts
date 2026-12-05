import { expect, it } from 'vitest';
import { selectReasoningProfile } from '../../../dashboard-next/lib/reasoningProfiles';

it('selects supported effort presets without changing the chosen model or provider', () => {
  expect(selectReasoningProfile('chatgpt-plus', 'gpt-6-astra', 'fast', ['low', 'medium', 'high'])).toEqual({ providerId: 'chatgpt-plus', modelId: 'gpt-6-astra', reasoningEffort: 'low' });
  expect(selectReasoningProfile('chatgpt-plus', 'gpt-6-astra', 'thinking', ['low', 'medium', 'high'])).toEqual({ providerId: 'chatgpt-plus', modelId: 'gpt-6-astra', reasoningEffort: 'high' });
});

it('does not reroute local or BYOK models or invent supported effort levels', () => {
  for (const [provider, model] of [['ollama', 'local-model'], ['anthropic', 'byok-model'], ['chatgpt-plus', 'unknown-model']]) {
    expect(selectReasoningProfile(provider, model, 'fast', [])).toEqual({ providerId: provider, modelId: model, reasoningEffort: null });
    expect(() => selectReasoningProfile(provider, model, 'thinking', [])).toThrow('not verified');
  }
});
