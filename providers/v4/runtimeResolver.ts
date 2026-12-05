/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * providers/v4/runtimeResolver.ts — Aiden v4.0.0
 *
 * Maps (providerId, modelId) → fully-wired `ProviderAdapter`.
 *
 * Walks the credential precedence chain:
 *   1. `apiKeyOverride` (CLI arg)
 *   2. `config.get('providers.{id}.apiKey')` (config.yaml — Phase 6+ via ConfigManager)
 *   3. `process.env[entry.apiKeyEnvVar]`
 *   4. `credentialResolver.getCredentialsForMode(apiMode)` (auth.json OAuth)
 *   5. Local providers (ollama) — no credentials needed
 *
 * Error contract: throws `ProviderError` with a clear, user-actionable
 * message when the provider/model is unknown or no credentials can be
 * resolved. The "available: ..." list in the error keeps the picker
 * unblocked even when the user typoed a name.
 *
 * Status: PHASE 5.
 *
 *   Aiden v4 collapses provider dispatch into one switch on `apiMode`
 *   because the per-provider quirks (URL stripping, OpenCode
 *   model-family inference, Azure auth bypass, AWS SDK chain) are
 *   deferred to Phase 8 / 13.
 */

import { ApiMode, ProviderAdapter, RuntimeResolution } from './types';
import { ProviderError } from './errors';
import {
  PROVIDER_REGISTRY,
  ProviderRegistryEntry,
  getProviderEntry,
} from './registry';
import {
  MODEL_CATALOG,
  ModelEntry,
  findModel,
  listModelsForProvider,
} from './modelCatalog';
import { CredentialResolver } from './credentialResolver';
import { ChatCompletionsAdapter } from './chatCompletionsAdapter';
import { MessageApiAdapter } from './messageApiAdapter';
import { ResponseStreamAdapter } from './responseStreamAdapter';
import { secureFetch, readTextBounded } from '../../moat/secureFetch';
import { LocalPromptToolsAdapter } from './localPromptToolsAdapter';
import { getModelDefaults } from './modelDefaults';
import {
  modelDeprecation,
  resolveModelSelection,
  type ModelVerification,
} from './providerModelAuthority';
// v4.14.x — every adapter the factory hands out is wrapped so a shared message
// preflight runs before ANY provider call. The single seam; no caller can skip it.
import { withMessagePreflight } from './preflightAdapter';
import {
  loadTokens,
  isExpired,
  PREFLIGHT_REFRESH_WINDOW_MS,
} from '../../core/v4/auth/tokenStore';
import type { AidenPaths } from '../../core/v4/paths';
import {
  credentialFingerprint,
  resolveApiCredential,
  type EffectiveCredentialResolution,
} from './credentialAuthority';
import { configureProviderAttemptLedger } from './providerAttemptAccounting';
import {
  fetchModels,
  type FetchModelsResult,
  type FetchedModel,
} from '../../core/v4/providers/modelFetch';

/**
 * Minimal interface RuntimeResolver consumes from the config layer. The
 * Phase 6 `core/v4/config.ts::ConfigManager` is the production
 * implementation; tests typically pass an inline `{ get: () => ... }`.
 */
export interface ConfigProvider {
  get(key: string): string | undefined;
  getRaw?(key: string): string | undefined;
}

export interface ResolveOptions {
  managedAccountId?: string;
  managedPaymentId?: string;
  reasoningEffort?: import('./reasoningSelection').ReasoningEffort | null;
  providerId: string;
  modelId: string;
  /** Override for API key — used by tests + CLI args. */
  apiKeyOverride?: string;
  /** Override for base URL — used by `custom_openai` and tests. */
  baseUrlOverride?: string;
  /** Reserved for `aiden doctor` diagnostics — currently unused. */
  credentialSourceHint?: 'cli' | 'config' | 'env' | 'auth.json' | 'default';
  /** Optional config provider — typically a Phase 6 `ConfigManager`. */
  config?: ConfigProvider;
  liveModelIds?: readonly string[];
  allowUnverifiedModel?: boolean;
  modelVerification?: ModelVerification;
  /**
   * Phase 18: Aiden user-data paths. When present and the resolved provider
   * has `oauth: { providerId }` in the registry, the credential chain
   * reads the bearer token from the tokenStore (`<paths.root>/auth/<id>.json`)
   * and passes it as the apiKey. Auto-refresh during inference is NOT done
   * here — when tokens are within the pre-flight refresh window, the
   * resolver throws a clear "run /auth refresh" error. (Auto-refresh during
   * inference is a v4.1 follow-up; v4.0 ships explicit /auth refresh.)
   */
  paths?: AidenPaths;
  /** Test/local-runtime seam for live Ollama inventory discovery. */
  fetchImpl?: typeof fetch;
}

export interface RuntimeResolverOptions {
  managed?: Pick<import('../../core/v4/product/managedClient').ManagedClient, 'resolve' | 'describe'>;
  fetchImpl?: typeof fetch;
  /** Short cache used between picker discovery and adapter resolution. */
  localModelCacheTtlMs?: number;
  /** Optional OS-backed credential seam used by local management surfaces.
   * The resolver receives plaintext only for the exact selected provider and
   * never persists or projects it. */
  secureCredentialResolver?: (input: {
    providerId: string;
    config?: ConfigProvider;
  }) => Promise<{ apiKey: string } | null>;
}

interface ResolvedCredentials {
  apiKey: string | null;
  source: RuntimeResolution['source'];
  oauthRefreshable?: boolean;
  endpoint: string;
  effective: EffectiveCredentialResolution;
}

/**
 * Models with an announced end-of-life, keyed `${providerId}:${modelId}`.
 * DeepSeek retires its legacy `deepseek-chat` / `deepseek-reasoner` aliases
 * on 2026-07-24 in favour of the V4 line — surface a one-line heads-up at
 * resolve time so a session on a dying model sees the date and the migration
 * target before it's pulled.
 */
const DEPRECATED_MODELS: Readonly<Record<string, { date: string; replacement: string }>> =
  Object.freeze({
    'deepseek:deepseek-chat':     { date: '2026-07-24', replacement: 'deepseek-v4-pro' },
    'deepseek:deepseek-reasoner': { date: '2026-07-24', replacement: 'deepseek-v4-pro' },
  });

/**
 * One-line deprecation notice for a resolved (provider, model), or null when
 * the model has no announced end-of-life. Pure — `resolve()` emits it via
 * `console.warn`; callers/tests can also consume the string directly.
 */
export function deprecationNotice(providerId: string, modelId: string): string | null {
  const shared = modelDeprecation(providerId, modelId);
  if (shared) {
    return `${providerId}:${modelId} stops working on ${shared.shutdownDate}; switch to ${shared.replacements.join(' or ')}.`;
  }
  const d = DEPRECATED_MODELS[`${providerId}:${modelId}`];
  if (!d) return null;
  return `${providerId}:${modelId} is deprecated and stops working on ${d.date} — switch to ${d.replacement}.`;
}

function inferLocalContextLength(modelId: string): number {
  const suffix = /(?:^|[-:])(\d+)(k|m)$/i.exec(modelId);
  if (!suffix) return 8_192;
  const amount = Number.parseInt(suffix[1], 10);
  if (!Number.isFinite(amount) || amount <= 0) return 8_192;
  return amount * (suffix[2].toLowerCase() === 'm' ? 1_000_000 : 1_000);
}

function localModelEntry(model: FetchedModel): ModelEntry {
  const catalog = findModel('ollama', model.id);
  if (catalog) return catalog;
  return {
    id: model.id,
    displayName: model.displayName || model.id,
    providerId: 'ollama',
    contextLength: model.contextLength ?? inferLocalContextLength(model.id),
    supportsToolCalling: true,
    supportsVision: false,
    supportsReasoning: false,
    isDefault: false,
    tier: 'standard',
    notes: 'Installed local model discovered from the live runtime.',
  };
}

export class RuntimeResolver {
  private localModelCache: {
    baseUrl: string;
    expiresAt: number;
    result: FetchModelsResult;
  } | null = null;

  constructor(
    private readonly credentialResolver: CredentialResolver,
    private readonly resolverOptions: RuntimeResolverOptions = {},
  ) {}

  /**
   * Read the actual Ollama inventory. A forced read is used each time the
   * model picker opens; the short cache then avoids a duplicate request when
   * the selected model is immediately resolved into an adapter.
   */
  async getLocalModelInventory(options: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    forceRefresh?: boolean;
  } = {}): Promise<FetchModelsResult> {
    const baseUrl = (options.baseUrl ?? PROVIDER_REGISTRY.ollama.baseUrl).replace(/\/+$/, '');
    const now = Date.now();
    if (
      !options.forceRefresh
      && this.localModelCache?.baseUrl === baseUrl
      && this.localModelCache.expiresAt > now
    ) {
      return this.localModelCache.result;
    }

    const result = await fetchModels({
      providerId: 'ollama',
      baseUrl,
      fetchImpl: options.fetchImpl ?? this.resolverOptions.fetchImpl,
    });
    const ttlMs = Math.max(0, this.resolverOptions.localModelCacheTtlMs ?? 2_000);
    this.localModelCache = { baseUrl, expiresAt: now + ttlMs, result };
    return result;
  }

  /**
   * Build a fully-wired adapter for `(providerId, modelId)`. Throws
   * `ProviderError` when the provider, model, or credentials are missing.
   */
  async resolve(options: ResolveOptions): Promise<ProviderAdapter> {
    if (options.paths) configureProviderAttemptLedger(options.paths.sessionsDb);
    if (options.providerId === 'aiden-managed') {
      if (!this.resolverOptions.managed) throw new ProviderError('Managed TEST is unavailable.', 'aiden-managed');
      return withMessagePreflight(await this.resolverOptions.managed.resolve(options));
    }
    const { entry, model, baseUrl, credentials } = await this.describeInternal(options);

    // One-line heads-up when a session resolves a model with an announced EOL.
    const eol = deprecationNotice(entry.id, model.id);
    if (eol) console.warn(`⚠️  ${eol}`);

    switch (entry.apiMode) {
      case 'chat_completions':
        if (!credentials.apiKey) {
          throw missingKeyError(entry);
        }
        return withMessagePreflight(new ChatCompletionsAdapter({
          baseUrl,
          apiKey: credentials.apiKey,
          model: model.id,
          providerName: entry.id,
          extraHeaders: entry.extraHeaders,
          // Phase v4.1.2-deepseek: per-model body defaults (e.g.
          // DeepSeek V4-Pro's mandatory thinking + reasoning_effort).
          // Undefined for models without registered defaults — adapter
          // skips the merge in that case.
          defaultExtraBody: getModelDefaults(entry.id, model.id)?.extraBody,
        }));

      case 'anthropic_messages':
        if (!credentials.apiKey) {
          throw missingKeyError(entry);
        }
        return withMessagePreflight(new MessageApiAdapter({
          baseUrl,
          apiKey: credentials.apiKey,
          model: model.id,
          providerName: entry.id,
          extraHeaders: entry.extraHeaders,
        }));

      case 'codex_responses':
        if (!credentials.apiKey) {
          throw missingKeyError(entry);
        }
        const { validateReasoningEffort } = await import('./reasoningSelection');
        const savedEffort = options.config?.get('model.provider') === entry.id
          && options.config?.get('model.modelId') === model.id
          ? options.config.get('model.reasoningEffort') : undefined;
        const reasoningEffort = validateReasoningEffort(entry.id, model.id,
          options.reasoningEffort === undefined ? savedEffort : options.reasoningEffort);
        return withMessagePreflight(new ResponseStreamAdapter({
          reasoningEffort,
          baseUrl,
          apiKey: credentials.apiKey,
          model: model.id,
          providerName: entry.id,
          extraHeaders: entry.extraHeaders,
        }));

      case 'ollama_prompt_tools':
        return withMessagePreflight(new LocalPromptToolsAdapter({
          baseUrl,
          model: model.id,
          providerName: entry.id,
        }));

      default:
        // Exhaustiveness guard — switch covers every member of ApiMode.
        throw new ProviderError(
          `Unsupported apiMode '${entry.apiMode satisfies never}' for provider '${entry.id}'.`,
          entry.id,
        );
    }
  }

  /**
   * Returns the resolution data without instantiating an adapter.
   * Useful for `aiden doctor` diagnostics or dry-run previews.
   */
  async describe(options: ResolveOptions): Promise<RuntimeResolution> {
    if (options.providerId === 'aiden-managed') {
      if (!this.resolverOptions.managed) throw new ProviderError('Managed TEST is unavailable.', 'aiden-managed');
      return this.resolverOptions.managed.describe(options);
    }
    const { entry, baseUrl, credentials } = await this.describeInternal(options);
    return {
      provider: entry.id,
      apiMode: entry.apiMode,
      baseUrl,
      apiKey: credentials.apiKey,
      oauthRefreshable: credentials.oauthRefreshable,
      source: credentials.source,
      effectiveCredential: credentials.effective,
    };
  }

  /** All providers in registry order — feeds the picker UI. */
  listProviders(): ProviderRegistryEntry[] {
    return Object.values(PROVIDER_REGISTRY);
  }

  /** All models for `providerId`. Empty when unknown — never throws. */
  listModels(providerId: string): ModelEntry[] {
    if (providerId === 'ollama' && this.localModelCache) {
      return this.localModelCache.result.models.map(localModelEntry);
    }
    return listModelsForProvider(providerId);
  }

  /** Read the first-party account catalogue without spending inference credits. */
  async listOfficialAccountModels(options: ResolveOptions): Promise<Set<string>> {
    const provider = options.providerId;
    if (provider !== 'openai' && provider !== 'anthropic') throw new Error('Account catalogue unavailable');
    const exactBase = provider === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com';
    const resolved = await this.describe(options);
    if (!resolved.apiKey || resolved.baseUrl.replace(/\/$/, '') !== exactBase) throw new Error('Configure the first-party API to check model availability');
    const response = await secureFetch(provider === 'openai' ? exactBase + '/models' : exactBase + '/v1/models?limit=1000', {
      headers: provider === 'openai' ? { Authorization: 'Bearer ' + resolved.apiKey }
        : { 'x-api-key': resolved.apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('The provider could not confirm the model catalogue');
    }
    const body = JSON.parse(await readTextBounded(response, 800_000));
    if (!Array.isArray(body.data)) throw new Error('The provider returned an invalid model catalogue');
    return new Set(body.data.flatMap((item: unknown) => {
      const id = item && typeof item === 'object' && 'id' in item ? item.id : null;
      return typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(id) ? [id] : [];
    }));
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private async describeInternal(options: ResolveOptions): Promise<{
    entry: ProviderRegistryEntry;
    model: ModelEntry;
    baseUrl: string;
    credentials: ResolvedCredentials;
  }> {
    const entry = getProviderEntry(options.providerId);
    if (!entry) {
      const available = Object.keys(PROVIDER_REGISTRY).join(', ');
      throw new ProviderError(
        `Provider '${options.providerId}' not found. Available: ${available}`,
        options.providerId,
      );
    }

    const localCredentials = entry.id === 'ollama' ? await this.resolveCredentials(entry, options) : undefined;
    let model: ModelEntry | undefined;
    if (entry.id === 'ollama') {
      const inventory = await this.getLocalModelInventory({
        baseUrl: localCredentials!.endpoint,
        fetchImpl: options.fetchImpl,
      });
      if (inventory.source !== 'live') {
        throw new ProviderError(
          `Ollama is offline or unavailable at ${localCredentials!.endpoint}. Start Ollama, then reopen \`/model\`.`,
          entry.id,
        );
      }
      if (inventory.models.length === 0) {
        throw new ProviderError(
          `No Ollama models are installed. Run \`ollama pull ${options.modelId}\`, then reopen \`/model\`.`,
          entry.id,
        );
      }
      const installed = inventory.models.find((candidate) => candidate.id === options.modelId);
      if (!installed) {
        throw new ProviderError(
          `Model '${options.modelId}' is not installed in Ollama. ` +
          `Installed: ${inventory.models.map((candidate) => candidate.id).join(', ')}. ` +
          `Run \`ollama pull ${options.modelId}\` explicitly if you want to install it.`,
          entry.id,
        );
      }
      model = localModelEntry(installed);
    } else {
      const persistedVerification = options.modelVerification
        ?? options.config?.get(`providers.${entry.id}.modelVerification`) as ModelVerification | undefined;
      model = resolveModelSelection({
        providerId: entry.id,
        modelId: options.modelId,
        verification: persistedVerification,
        liveModelIds: options.liveModelIds,
        allowUnverified: options.allowUnverifiedModel,
      })?.model;
    }
    if (!model) {
      const available = listModelsForProvider(entry.id)
        .map((m) => m.id)
        .join(', ');
      throw new ProviderError(
        `Model '${options.modelId}' not found for provider '${entry.id}'. ` +
          `Available: ${available || '(none)'}`,
        entry.id,
      );
    }

    const credentials = localCredentials ?? await this.resolveCredentials(entry, options);
    const baseUrl = credentials.endpoint;
    return { entry, model, baseUrl, credentials };
  }

  private async resolveCredentials(
    entry: ProviderRegistryEntry,
    options: ResolveOptions,
  ): Promise<ResolvedCredentials> {
    const direct = await resolveApiCredential({
      providerId: entry.id,
      envVar: entry.apiKeyEnvVar,
      registryEndpoint: entry.baseUrl,
      override: options.apiKeyOverride,
      endpointOverride: options.baseUrlOverride,
      config: options.config,
      paths: options.paths,
    });
    if (direct.apiKey && direct.effective.credentialSource === 'explicit_override') {
      return {
        apiKey: direct.apiKey,
        source: 'cli',
        endpoint: direct.endpoint,
        effective: direct.effective,
      };
    }

    // 1b. Phase 18: OAuth bearer from tokenStore. Wins over config/env so
    // a stale env var can't shadow a fresh OAuth login. Only applies when
    // the registry entry declares `oauth.providerId` AND the caller passed
    // a paths handle (boot path does; tests opt in).
    if (entry.oauth && options.paths) {
      const tokens = await loadTokens(options.paths, entry.oauth.providerId);
      if (tokens && tokens.accessToken) {
        if (isExpired(tokens, PREFLIGHT_REFRESH_WINDOW_MS)) {
          throw new ProviderError(
            `OAuth token for ${entry.id} is expired or about to expire. ` +
              `Run \`/auth refresh ${entry.id}\` (or \`/auth login ${entry.id}\` if refresh fails).`,
            entry.id,
          );
        }
        return {
          apiKey: tokens.accessToken,
          source: 'auth.json',
          oauthRefreshable: !!tokens.refreshToken,
          endpoint: direct.endpoint,
          effective: {
            ...direct.effective,
            credentialSource: 'oauth_store',
            credentialFingerprint: credentialFingerprint(tokens.accessToken),
            configured: true,
          },
        };
      }
      // No tokens for an OAuth-only provider — surface the clearest error.
      if (entry.apiKeyEnvVar === null) {
        throw new ProviderError(
          `${entry.id} requires OAuth login. Run \`/auth login ${entry.id}\`.`,
          entry.id,
        );
      }
    }

    // 2. OS-backed secret authority. This sits ahead of legacy inline/env
    // configuration because an explicit Workbench-managed credential is the
    // operator's current selection. OAuth remains ahead of it for providers
    // whose registry contract is subscription authentication.
    if (this.resolverOptions.secureCredentialResolver) {
      const secure = await this.resolverOptions.secureCredentialResolver({
        providerId: entry.id,
        config: options.config,
      });
      if (secure?.apiKey) {
        return {
          apiKey: secure.apiKey,
          source: 'config',
          endpoint: direct.endpoint,
          effective: {
            ...direct.effective,
            credentialSource: 'secure_store',
            credentialFingerprint: credentialFingerprint(secure.apiKey),
            configured: true,
          },
        };
      }
    }

    if (direct.apiKey) {
      const source = direct.effective.credentialSource === 'inline_config' ? 'config' : 'env';
      return {
        apiKey: direct.apiKey,
        source,
        endpoint: direct.endpoint,
        effective: direct.effective,
      };
    }

    // 4. OAuth via credentialResolver.
    if (
      entry.apiMode === 'anthropic_messages' ||
      entry.apiMode === 'codex_responses'
    ) {
      try {
        const creds = await this.credentialResolver.getCredentialsForMode(entry.apiMode);
        const refreshed = await this.credentialResolver.refreshIfNeeded(creds);
        const token = refreshed.oauthToken ?? refreshed.apiKey;
        if (token && token.length > 0) {
          return {
            apiKey: token,
            source: 'auth.json',
            oauthRefreshable: refreshed.oauthRefreshable,
            endpoint: direct.endpoint,
            effective: {
              ...direct.effective,
              credentialSource: 'legacy_store',
              credentialFingerprint: credentialFingerprint(token),
              configured: true,
            },
          };
        }
      } catch (err) {
        // No usable auth.json entry — surface a clearer error for OAuth-only
        // providers and fall through for paid providers that still might
        // succeed via a missing env var (handled by the missingKeyError
        // below). Phase 21 #5: the canonical subscription OAuth provider
        // hits the entry.oauth fast-path above, so this
        // legacy branch only fires for raw protocol apiMode values
        // entries that lack oauth.providerId — i.e. nothing in the live
        // registry today, kept as a safety net for custom-config providers.
        if (entry.apiKeyEnvVar === null) {
          throw new ProviderError(
            `OAuth credentials missing or expired for ${entry.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
            entry.id,
            undefined,
            err,
          );
        }
      }
    }

    // 5. Local providers — no credentials required.
    if (entry.apiMode === 'ollama_prompt_tools') {
      return {
        apiKey: null,
        source: 'default',
        endpoint: direct.endpoint,
        effective: {
          ...direct.effective,
          credentialSource: 'local_runtime',
          configured: true,
        },
      };
    }

    return {
      apiKey: null,
      source: 'default',
      endpoint: direct.endpoint,
      effective: direct.effective,
    };
  }
}

function missingKeyError(entry: ProviderRegistryEntry): ProviderError {
  if (entry.apiKeyEnvVar) {
    return new ProviderError(
      `No API key found for ${entry.id}. Set the ${entry.apiKeyEnvVar} environment variable ` +
        `or add it to config.yaml under providers.${entry.id}.apiKey.`,
      entry.id,
    );
  }
  return new ProviderError(
    `No credentials found for ${entry.id}. Run 'aiden model' to authenticate.`,
    entry.id,
  );
}

// Make MODEL_CATALOG re-exportable at the resolver entry point so callers
// don't need to import from two files when both are needed.
export { MODEL_CATALOG };
