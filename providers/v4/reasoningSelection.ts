/** Copyright (c) 2026 Shiva Deore (Taracod). AGPL-3.0. */

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const STANDARD: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
const EXTENDED: readonly ReasoningEffort[] = [...STANDARD, 'xhigh'];
const MAXIMUM: readonly ReasoningEffort[] = [...EXTENDED, 'max'];

/** Direct Responses capabilities, not Codex app orchestration modes.
 * Ultra delegates work in Codex and is rejected by the OAuth inference endpoint.
 * Unknown providers/models stay provider-controlled rather than guessing. */
export function reasoningLevels(providerId: string, modelId: string): readonly ReasoningEffort[] {
  if (providerId === 'openai' && ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'].includes(modelId)) return MAXIMUM;
  if (providerId !== 'chatgpt-plus') return [];
  if (['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].includes(modelId)) return MAXIMUM;
  if (['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.2', 'gpt-5.1-codex-max'].includes(modelId)) return EXTENDED;
  if (['gpt-5.1-codex-mini', 'gpt-5'].includes(modelId)) return STANDARD;
  return [];
}

export function readReasoningEffort(providerId: string, modelId: string, value: unknown): ReasoningEffort | null {
  return typeof value === 'string' && reasoningLevels(providerId, modelId).includes(value as ReasoningEffort)
    ? value as ReasoningEffort : null;
}

export function validateReasoningEffort(providerId: string, modelId: string, value: unknown): ReasoningEffort | null {
  if (value === undefined || value === null) return null;
  const levels = reasoningLevels(providerId, modelId);
  const effort = readReasoningEffort(providerId, modelId, value);
  if (!effort) {
    throw new Error(`Unsupported reasoning effort for ${providerId}/${modelId}. Choose ${levels.join(', ') || 'provider default'}.`);
  }
  return effort;
}
