/** Copyright (c) 2026 Shiva Deore (Taracod). AGPL-3.0. */
export type ReasoningProfile = 'fast' | 'thinking';

/** Presets on the explicit inference route, never a provider/model router. */
export function selectReasoningProfile(providerId: string, modelId: string, profile: ReasoningProfile, supported: readonly string[]): {
  providerId: string; modelId: string; reasoningEffort: 'low' | 'high' | null;
} {
  if (profile === 'fast') return { providerId, modelId, reasoningEffort: supported.includes('low') ? 'low' : null };
  if (profile !== 'thinking' || !supported.includes('high')) {
    throw new Error('Aiden Thinking is not verified for this model. Choose a supported model explicitly or keep provider-managed reasoning.');
  }
  return { providerId, modelId, reasoningEffort: 'high' };
}
