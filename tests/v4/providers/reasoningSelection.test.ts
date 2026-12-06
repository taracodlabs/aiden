/** Copyright (c) 2026 Shiva Deore (Taracod). AGPL-3.0. */
import { expect, it } from 'vitest';
import { reasoningLevels, readReasoningEffort, validateReasoningEffort } from '../../../providers/v4/reasoningSelection';

it('exposes legacy supported effort only for the selected provider and model', () => {
  expect(reasoningLevels('chatgpt-plus', 'gpt-5.4-mini')).toEqual(['low', 'medium', 'high', 'xhigh']);
  expect(reasoningLevels('openai', 'gpt-5.4-mini')).toEqual([]);
  expect(reasoningLevels('ollama', 'qwen3:4b')).toEqual([]);
  expect(reasoningLevels('chatgpt-plus', 'unknown')).toEqual([]);
});

it('falls back for invalid persisted data and rejects explicitly unsupported settings', () => {
  expect(readReasoningEffort('chatgpt-plus', 'gpt-5.4-mini', 'ultra')).toBeNull();
  expect(validateReasoningEffort('chatgpt-plus', 'gpt-5.4-mini', null)).toBeNull();
  expect(() => validateReasoningEffort('chatgpt-plus', 'gpt-5.4-mini', 'max')).toThrow('Unsupported reasoning effort');
  expect(() => validateReasoningEffort('ollama', 'qwen3:4b', 'high')).toThrow('Unsupported reasoning effort');
});
