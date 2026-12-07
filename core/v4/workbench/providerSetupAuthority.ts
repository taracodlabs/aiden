/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { randomUUID } from 'node:crypto';

import type { AidenPaths } from '../paths';
import type { SessionStore } from '../sessionStore';
import {
  OAuthProviderRuntime,
  type OAuthProviderRegistry,
} from '../auth/providerAuth';
import { loadTokens } from '../auth/tokenStore';
import type { RuntimeResolver, ConfigProvider } from '../../../providers/v4/runtimeResolver';
import type { ProviderRegistryEntry } from '../../../providers/v4/registry';
import type { ModelEntry } from '../../../providers/v4/modelCatalog';
import { reasoningLevels, readReasoningEffort, validateReasoningEffort, type ReasoningEffort } from '../../../providers/v4/reasoningSelection';
import {
  runRuntimeReadinessTransaction,
  readinessMatchesRuntime,
  type ProviderReadinessRecord,
} from '../../../providers/v4/providerReadiness';

export type ProviderAuthKind = 'oauth' | 'api_key' | 'local' | 'device_code' | 'subscription' | 'none';
export type ProviderSetupAction = 'connect' | 'disconnect' | 'replaceCredential' | 'test' | 'refreshModels';
export type ProviderConnectionState = 'connected' | 'not_configured' | 'needs_attention' | 'local_ready' | 'local_unavailable';

export interface ProviderSetupConfig extends ConfigProvider {
  getValue<T = unknown>(key: string, fallback?: T): T | undefined;
  set(key: string, value: unknown): void;
  save(): Promise<void>;
  usesPaths?(paths: AidenPaths): boolean;
}

export interface ProviderSetupSecretAuthority {
  backendHealth(): { backend: string; available: boolean; protectedByOs: boolean; detail: string };
  health(handle: string): { exists: boolean; status?: string; backend?: string; available: boolean; protectedByOs: boolean };
  create(input: {
    namespace: { providerId: string; workspaceId: string; ownerId: string };
    label: string;
    value: string;
  }): Promise<string>;
  resolve(handle: string, scope: { workspaceId: string; ownerId: string }): Promise<string>;
  replace(handle: string, value: string, scope: { workspaceId: string; ownerId: string }): Promise<void>;
  delete(handle: string, scope: { workspaceId: string; ownerId: string }): Promise<void>;
}

export interface WorkbenchProviderModel {
  reasoningLevels?: readonly ReasoningEffort[];
  id: string;
  displayName: string;
  contextLength?: number;
  supportsToolCalling?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  available: boolean;
  catalogueStatus?: 'unverified' | 'listed' | 'not_listed';
}

export interface WorkbenchProviderProjection {
  id: string;
  displayName: string;
  description: string;
  authKinds: ProviderAuthKind[];
  requiredFields: string[];
  actions: ProviderSetupAction[];
  connectionState: ProviderConnectionState;
  configured: boolean;
  healthy: boolean;
  credentialHint?: string;
  account?: string;
  models: WorkbenchProviderModel[];
  currentModel: string | null;
  default: boolean;
  detail?: string;
}

export interface WorkbenchProviderSnapshot {
  providers: WorkbenchProviderProjection[];
  defaultSelection: { providerId: string; modelId: string; reasoningEffort?: ReasoningEffort } | null;
  sessionSelection: { sessionId: string; providerId: string; modelId: string; reasoningEffort?: ReasoningEffort } | null;
  secretStorage: { backend: string; available: boolean; protectedByOs: boolean; detail: string };
}

export interface WorkbenchAuthSession {
  authSessionId: string;
  providerId: string;
  method: 'oauth' | 'device_code';
  state: 'starting' | 'waiting_for_user' | 'connected' | 'failed' | 'expired' | 'denied' | 'cancelled';
  createdAt: number;
  expiresAt: number;
  verificationUri?: string;
  userCode?: string;
  account?: string;
  detail?: string;
}

interface SessionBindingStore {
  ensureSession(id: string, options?: { providerId?: string; modelId?: string }): unknown;
  getSession(id: string): { providerId: string | null; modelId: string | null; metadata?: Record<string, unknown> } | null;
  updateSession(id: string, updates: { providerId?: string | null; modelId?: string | null; metadata?: Record<string, unknown> }): void;
}

type ReadinessProbe = (input: {
  paths: AidenPaths;
  config: ProviderSetupConfig;
  resolver: RuntimeResolver;
  providerId: string;
  modelId: string;
  apiKeyOverride?: string;
  signal?: AbortSignal;
}) => Promise<ProviderReadinessRecord>;

export interface WorkbenchProviderSetupAuthority {
  snapshot(sessionId?: string): Promise<WorkbenchProviderSnapshot>;
  connectApiKey(input: { providerId: string; modelId: string; credential: string }): Promise<WorkbenchProviderProjection>;
  replaceCredential(input: { providerId: string; modelId: string; credential: string }): Promise<WorkbenchProviderProjection>;
  disconnect(providerId: string): Promise<WorkbenchProviderProjection>;
  test(input: { providerId: string; modelId: string; credential?: string; signal?: AbortSignal }): Promise<WorkbenchProviderProjection>;
  refreshModels(providerId: string): Promise<WorkbenchProviderProjection>;
  setSessionModel(input: { sessionId: string; providerId: string; modelId: string; reasoningEffort?: unknown }): Promise<{ sessionId: string; providerId: string; modelId: string }>;
  setDefaultModel(input: { providerId: string; modelId: string; reasoningEffort?: unknown }): Promise<{ providerId: string; modelId: string }>;
  startOAuth(providerId: string): Promise<WorkbenchAuthSession>;
  authSession(authSessionId: string): WorkbenchAuthSession | null;
  cancelOAuth?(authSessionId: string): WorkbenchAuthSession | null;
}

const CREDENTIAL_HANDLE_KEY = (providerId: string) => `providers.${providerId}.credentialHandle`;
const CREDENTIAL_HINT_KEY = (providerId: string) => `providers.${providerId}.credentialHint`;

function authKinds(entry: ProviderRegistryEntry): ProviderAuthKind[] {
  if (entry.oauth) {
    return entry.id === 'chatgpt-plus'
      ? ['oauth', 'device_code', 'subscription']
      : ['oauth'];
  }
  if (entry.apiMode === 'ollama_prompt_tools') return ['local'];
  if (entry.apiKeyEnvVar) return ['api_key'];
  return ['none'];
}

function actions(entry: ProviderRegistryEntry): ProviderSetupAction[] {
  if (entry.apiMode === 'ollama_prompt_tools') return ['test', 'refreshModels'];
  if (entry.oauth) return ['connect', 'disconnect', 'test', 'refreshModels'];
  if (entry.apiKeyEnvVar) return ['connect', 'disconnect', 'replaceCredential', 'test', 'refreshModels'];
  return ['test', 'refreshModels'];
}

function projectModel(model: ModelEntry): WorkbenchProviderModel {
  const levels = reasoningLevels(model.providerId, model.id);
  return {
    ...(levels.length ? { reasoningLevels: levels } : {}),
    id: model.id,
    displayName: model.displayName,
    contextLength: model.contextLength,
    supportsToolCalling: model.supportsToolCalling,
    supportsVision: model.supportsVision,
    supportsReasoning: model.supportsReasoning,
    available: true,
  };
}

function maskedHint(value: string): string {
  const suffix = [...value.trim()].slice(-4).join('');
  return suffix ? `••••${suffix}` : '••••';
}

function safeDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/(?:sk|gsk|key|token|secret)[-_][A-Za-z0-9._-]{4,}/gi, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 500);
}

function readinessHealthy(record: ProviderReadinessRecord | undefined): boolean {
  return record?.state === 'complete'
    && record.plainCompletionStatus === 'verified'
    && record.toolCallStatus === 'verified';
}

export function createSecureProviderCredentialResolver(input: {
  secrets: ProviderSetupSecretAuthority;
  scope: { ownerId: string; workspaceId: string };
}) {
  return async (request: { providerId: string; config?: ConfigProvider }) => {
    const handle = request.config?.get(CREDENTIAL_HANDLE_KEY(request.providerId));
    if (!handle) return null;
    const health = input.secrets.health(handle);
    if (!health.exists || health.status === 'revoked' || !health.available) return null;
    return { apiKey: await input.secrets.resolve(handle, input.scope) };
  };
}

export function createWorkbenchProviderSetupAuthority(options: {
  paths: AidenPaths;
  config: ProviderSetupConfig;
  resolver: RuntimeResolver;
  secrets: ProviderSetupSecretAuthority;
  secretScope: { ownerId: string; workspaceId: string };
  sessionStore?: SessionStore | SessionBindingStore;
  oauthRegistry?: OAuthProviderRegistry;
  openBrowser?: (url: string) => Promise<void>;
  probe?: ReadinessProbe;
  now?: () => number;
  idFactory?: () => string;
}): WorkbenchProviderSetupAuthority {
  const now = options.now ?? Date.now;
  const idFactory = options.idFactory ?? randomUUID;
  const probe = options.probe ?? (runRuntimeReadinessTransaction as unknown as ReadinessProbe);
  const authSessions = new Map<string, WorkbenchAuthSession>();
  const pendingAuth = new Map<string, AbortController>();
  function finishAuth(session: WorkbenchAuthSession, state: WorkbenchAuthSession['state'], detail?: string) {
    session.state = state;
    session.detail = detail;
    delete session.userCode;
    delete session.verificationUri;
  }
  const localModels = new Map<string, ModelEntry[]>();
  const officialModels = new Map<string, Set<string>>();

  const entry = (providerId: string): ProviderRegistryEntry => {
    const found = options.resolver.listProviders().find((provider) => provider.id === providerId);
    if (!found) throw new Error(`Unknown provider '${providerId}'`);
    return found;
  };

  const models = (providerId: string): ModelEntry[] => localModels.get(providerId) ?? options.resolver.listModels(providerId);

  const requireModel = async (providerId: string, modelId: string, apiKeyOverride?: string): Promise<void> => {
    const selected = models(providerId).find((model) => model.id === modelId);
    if (!selected) throw new Error(`Model '${modelId}' is not available for '${providerId}'`);
    await options.resolver.describe({
      providerId,
      modelId,
      config: options.config,
      paths: options.paths,
      ...(apiKeyOverride ? { apiKeyOverride } : {}),
    });
  };

  const project = async (providerId: string): Promise<WorkbenchProviderProjection> => {
    const provider = entry(providerId);
    const handle = options.config.get(CREDENTIAL_HANDLE_KEY(providerId));
    const hint = options.config.get(CREDENTIAL_HINT_KEY(providerId));
    const persistedReadiness = options.config.getValue<ProviderReadinessRecord>(`providers.${providerId}.readiness`);
    const oauth = provider.oauth ? await loadTokens(options.paths, provider.oauth.providerId) : null;
    const envConfigured = Boolean(provider.apiKeyEnvVar && process.env[provider.apiKeyEnvVar]);
    const inlineConfigured = Boolean(options.config.get(`providers.${providerId}.apiKey`));
    const secureConfigured = Boolean(handle && options.secrets.health(handle).exists);
    const configured = provider.apiMode === 'ollama_prompt_tools'
      ? localModels.has(providerId)
      : Boolean(oauth || secureConfigured || envConfigured || inlineConfigured);
    let readiness = persistedReadiness;
    let readinessIsStale = false;
    if (configured && readiness && provider.apiMode !== 'ollama_prompt_tools') {
      try {
        const resolution = await options.resolver.describe({
          providerId,
          modelId: readiness.model,
          config: options.config,
          paths: options.paths,
        });
        if (!readinessMatchesRuntime(readiness, resolution, readiness.model)) {
          readiness = undefined;
          readinessIsStale = true;
        }
      } catch {
        readiness = undefined;
        readinessIsStale = true;
      }
    }
    const healthy = readinessHealthy(readiness)
      || (provider.apiMode === 'ollama_prompt_tools' && (localModels.get(providerId)?.length ?? 0) > 0);
    const defaultProvider = options.config.get('model.provider');
    const currentModel = defaultProvider === providerId ? options.config.get('model.modelId') ?? null : null;
    let connectionState: ProviderConnectionState = 'not_configured';
    if (provider.apiMode === 'ollama_prompt_tools') {
      connectionState = healthy ? 'local_ready' : 'local_unavailable';
    } else if (configured && healthy) connectionState = 'connected';
    else if (configured) connectionState = 'needs_attention';
    return {
      id: provider.id,
      displayName: provider.displayName,
      description: provider.description,
      authKinds: authKinds(provider),
      requiredFields: provider.apiKeyEnvVar ? ['apiKey'] : [],
      actions: actions(provider),
      connectionState,
      configured,
      healthy,
      ...(hint ? { credentialHint: hint } : {}),
      ...(oauth?.account ? { account: oauth.account } : {}),
      models: models(providerId).map(model => {
        const listing = officialModels.get(providerId);
        return {
          ...projectModel(model),
          ...(providerId === 'anthropic' || providerId === 'openai'
            ? { catalogueStatus: listing ? (listing.has(model.id) ? 'listed' as const : 'not_listed' as const) : 'unverified' as const }
            : {}),
        };
      }),
      currentModel,
      default: defaultProvider === providerId,
      ...(readinessIsStale
        ? { detail: 'Runtime verification is required for the current credential.' }
        : readiness?.verificationErrorCategory
        ? { detail: readiness.verificationErrorCategory.replace(/_/g, ' ') }
        : {}),
    };
  };

  const persistCredential = async (input: { providerId: string; credential: string }): Promise<void> => {
    const provider = entry(input.providerId);
    if (!provider.apiKeyEnvVar || provider.oauth || provider.apiMode === 'ollama_prompt_tools') {
      throw new Error(`${provider.displayName} does not accept an API key in Workbench`);
    }
    const credential = input.credential.trim();
    if (!credential || credential.length > 256_000) throw new Error('API key is required');
    const current = options.config.get(CREDENTIAL_HANDLE_KEY(provider.id));
    officialModels.delete(provider.id);
    if (current) await options.secrets.replace(current, credential, options.secretScope);
    else {
      const handle = await options.secrets.create({
        namespace: { providerId: provider.id, ...options.secretScope },
        label: `${provider.displayName} API credential`,
        value: credential,
      });
      options.config.set(CREDENTIAL_HANDLE_KEY(provider.id), handle);
    }
    options.config.set(CREDENTIAL_HINT_KEY(provider.id), maskedHint(credential));
    await options.config.save();
  };

  const test = async (input: { providerId: string; modelId: string; credential?: string; signal?: AbortSignal }) => {
    await requireModel(input.providerId, input.modelId, input.credential);
    await probe({
      paths: options.paths,
      config: options.config,
      resolver: options.resolver,
      providerId: input.providerId,
      modelId: input.modelId,
      ...(input.credential ? { apiKeyOverride: input.credential } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return project(input.providerId);
  };

  const connectApiKey = async (input: { providerId: string; modelId: string; credential: string }) => {
    await requireModel(input.providerId, input.modelId, input.credential);
    await probe({
      paths: options.paths,
      config: options.config,
      resolver: options.resolver,
      providerId: input.providerId,
      modelId: input.modelId,
      apiKeyOverride: input.credential,
    });
    await persistCredential(input);
    return project(input.providerId);
  };

  return {
    async snapshot(sessionId) {
      const defaultProvider = options.config.get('model.provider');
      const defaultModel = options.config.get('model.modelId');
      const session = sessionId && options.sessionStore ? options.sessionStore.getSession(sessionId) : null;
      const defaultEffort = defaultProvider && defaultModel
        ? readReasoningEffort(defaultProvider, defaultModel, options.config.getValue('model.reasoningEffort')) : null;
      const sessionEffort = session?.providerId && session.modelId
        ? readReasoningEffort(session.providerId, session.modelId, session.metadata?.reasoningEffort) : null;
      return {
        providers: await Promise.all(options.resolver.listProviders().map((provider) => project(provider.id))),
        defaultSelection: defaultProvider && defaultModel
          ? { providerId: defaultProvider, modelId: defaultModel, ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}) }
          : null,
        sessionSelection: sessionId && session?.providerId && session.modelId
          ? { sessionId, providerId: session.providerId, modelId: session.modelId, ...(sessionEffort ? { reasoningEffort: sessionEffort } : {}) }
          : null,
        secretStorage: options.secrets.backendHealth(),
      };
    },
    connectApiKey,
    replaceCredential: connectApiKey,
    async disconnect(providerId) {
      const provider = entry(providerId);
      officialModels.delete(providerId);
      if (provider.oauth && options.oauthRegistry) {
        await options.oauthRegistry.runtimeFor(provider.oauth.providerId, options.paths)?.logout();
      }
      const handle = options.config.get(CREDENTIAL_HANDLE_KEY(providerId));
      if (handle) await options.secrets.delete(handle, options.secretScope);
      options.config.set(CREDENTIAL_HANDLE_KEY(providerId), null);
      options.config.set(CREDENTIAL_HINT_KEY(providerId), null);
      options.config.set(`providers.${providerId}.readiness`, null);
      await options.config.save();
      return project(providerId);
    },
    test,
    async refreshModels(providerId) {
      const provider = entry(providerId);
      if (providerId === 'openai' || providerId === 'anthropic') {
        const model = models(providerId).find(item => item.isDefault);
        if (!model) throw new Error('No first-party catalogue baseline is available');
        officialModels.delete(providerId);
        const found = await options.resolver.listOfficialAccountModels({
          providerId, modelId: model.id, config: options.config, paths: options.paths,
        });
        officialModels.set(providerId, found);
      }
      if (provider.apiMode === 'ollama_prompt_tools') {
        const inventory = await options.resolver.getLocalModelInventory({
          baseUrl: options.config.get('providers.ollama.baseUrl') ?? undefined,
          forceRefresh: true,
        });
        if (inventory.source === 'live') {
          localModels.set(providerId, inventory.models.map((model) => ({
            id: model.id,
            displayName: model.displayName || model.id,
            providerId,
            contextLength: model.contextLength ?? 8_192,
            supportsToolCalling: true,
            supportsVision: false,
            supportsReasoning: false,
            isDefault: false,
            tier: 'standard',
          })));
        } else localModels.delete(providerId);
      }
      return project(providerId);
    },
    async setSessionModel({ sessionId, providerId, modelId, reasoningEffort }) {
      if (!sessionId.trim()) throw new Error('Session identity is required');
      const effort = validateReasoningEffort(providerId, modelId, reasoningEffort);
      await requireModel(providerId, modelId);
      if (!options.sessionStore) throw new Error('Durable session model switching is unavailable');
      options.sessionStore.ensureSession(sessionId);
      const current = options.sessionStore.getSession(sessionId);
      const unchangedModel = current?.providerId === providerId && current.modelId === modelId;
      const metadata = { ...current?.metadata };
      if (reasoningEffort !== undefined || !unchangedModel) {
        if (effort) metadata.reasoningEffort = effort;
        else delete metadata.reasoningEffort;
      }
      options.sessionStore.updateSession(sessionId, { providerId, modelId, metadata });
      return { sessionId, providerId, modelId };
    },
    async setDefaultModel({ providerId, modelId, reasoningEffort }) {
      const effort = validateReasoningEffort(providerId, modelId, reasoningEffort);
      await requireModel(providerId, modelId);
      const unchangedModel = options.config.get('model.provider') === providerId
        && options.config.get('model.modelId') === modelId;
      options.config.set('model.provider', providerId);
      options.config.set('model.modelId', modelId);
      if (effort || (!unchangedModel && options.config.getValue('model.reasoningEffort') != null)
        || reasoningEffort === null) {
        options.config.set('model.reasoningEffort', effort);
      }
      await options.config.save();
      return { providerId, modelId };
    },
    async startOAuth(providerId) {
      const provider = entry(providerId);
      const oauth = provider.oauth && options.oauthRegistry?.runtimeFor(provider.oauth.providerId, options.paths);
      if (!provider.oauth || !oauth) throw new Error(`${provider.displayName} has no available Workbench OAuth flow`);
      const createdAt = now();
      for (const [id, prior] of authSessions) {
        if (prior.expiresAt <= createdAt && pendingAuth.has(id)) {
          finishAuth(prior, 'expired');
          pendingAuth.get(id)?.abort();
        }
        if (prior.expiresAt + 60_000 <= createdAt && !pendingAuth.has(id)) authSessions.delete(id);
        if (prior.providerId === providerId && (prior.state === 'starting' || prior.state === 'waiting_for_user')) return { ...prior };
      }
      if (authSessions.size >= 64) throw new Error('Too many sign-in attempts. Try again shortly.');
      const authSessionId = `auth_${idFactory().replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)}`;
      const session: WorkbenchAuthSession = {
        authSessionId,
        providerId,
        method: provider.id === 'chatgpt-plus' ? 'device_code' : 'oauth',
        state: 'starting',
        createdAt,
        expiresAt: createdAt + 15 * 60_000,
      };
      authSessions.set(authSessionId, session);
      const controller = new AbortController();
      pendingAuth.set(authSessionId, controller);
      const allowedUrl = 'https://auth.openai.com/codex/device';
      const sleep = (ms: number) => import('node:timers/promises').then(timers => timers.setTimeout(ms, undefined, { signal: controller.signal }));
      void oauth.login({
        signal: controller.signal,
        onTokensAccepted() { pendingAuth.delete(authSessionId); },
        log() { /* OAuth messages never enter the Workbench logs. */ },
        onAuthorization({ url, userCode, expiresAt }) {
          controller.signal.throwIfAborted();
          if (session.method !== 'device_code' || url !== allowedUrl || !userCode || !/^[A-Z0-9-]{4,32}$/.test(userCode)) {
            throw new Error('Provider sign-in instructions could not be validated');
          }
          Object.assign(session, { verificationUri: url, userCode, expiresAt: Math.min(session.expiresAt, expiresAt), state: 'waiting_for_user' });
        },
        async openBrowser(url) {
          controller.signal.throwIfAborted();
          if (session.method === 'device_code' && url === session.verificationUri) await options.openBrowser?.(url);
        },
        async prompt() { throw new Error('This OAuth flow requires an interactive browser response'); },
        sleep,
      }).then(async (tokens) => {
        controller.signal.throwIfAborted();
        const selectedModel = options.config.get('model.provider') === providerId
          ? options.config.get('model.modelId')
          : models(providerId).find((model) => model.isDefault)?.id ?? models(providerId)[0]?.id;
        if (!selectedModel) throw new Error(`No model is available for ${provider.displayName}`);
        const projection = await test({ providerId, modelId: selectedModel });
        if (!projection.healthy) {
          throw new Error(projection.detail ?? 'Runtime readiness verification did not complete');
        }
        finishAuth(session, 'connected', 'Connected and verified');
        if (tokens.account) session.account = tokens.account;
      }).catch((error) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : '';
        const state = now() >= session.expiresAt || /expired|timed out/i.test(message) ? 'expired'
          : /authorization denied/i.test(message) ? 'denied' : 'failed';
        finishAuth(session, state, state === 'failed' ? 'Sign-in could not be verified. Try again.' : undefined);
      }).finally(() => pendingAuth.delete(authSessionId));
      return { ...session };
    },
    authSession(authSessionId) {
      const session = authSessions.get(authSessionId);
      if (!session) return null;
      if (pendingAuth.has(authSessionId) && now() >= session.expiresAt) {
        finishAuth(session, 'expired');
        pendingAuth.get(authSessionId)?.abort();
      }
      return { ...session };
    },
    cancelOAuth(authSessionId) {
      const session = authSessions.get(authSessionId);
      if (!session) return null;
      const pending = pendingAuth.get(authSessionId);
      if (pending && !pending.signal.aborted) {
        finishAuth(session, 'cancelled');
        pending.abort();
      }
      return { ...session };
    },
  };
}
