/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import type { IntegrationRuntime } from '../integrations/runtime';
import type { IntegrationActionDescriptor } from '../integrations/types';
import type { ScriptStep } from '../automation/types';

export interface WorkbenchAppPreviewInput {
  accountId: string; actionId: string; schemaVersion: string; providerActionVersion: string;
  input: Record<string, unknown>;
}

export interface WorkbenchAppPreview {
  account: WorkbenchConnectedAccount;
  step: Extract<ScriptStep, { kind: 'app_action' }>;
  digest: string;
  approvalRequired: boolean;
}

export interface WorkbenchAppProvider {
  id: string;
  label: string;
  health: string;
  detail?: string;
}

export interface WorkbenchAppToolkit {
  providerId: string;
  toolkitId: string;
  label: string;
}

export interface WorkbenchConnectedAccount {
  accountId: string;
  providerId: string;
  toolkitId: string;
  label: string;
  status: string;
  health: string;
  scopes: string[];
  lastCheckedAt: number | null;
}

export interface WorkbenchAppsSnapshot {
  pendingConnections?: Array<{ connectionId: string; providerId: string; toolkitId: string; label: string | null; expiresAt: number | null; createdAt: number }>;
  providers: WorkbenchAppProvider[];
  toolkits: WorkbenchAppToolkit[];
  accounts: WorkbenchConnectedAccount[];
  configuration: { workbench: boolean; command?: string };
}

export interface WorkbenchAppsPort {
  pending?(): NonNullable<WorkbenchAppsSnapshot['pendingConnections']>;
  resume?(connectionId: string): Promise<{ connectionId: string; providerId: string; toolkitId: string; authorizationUrl?: string; userCode?: string; expiresAt?: number }>;
  cancel?(connectionId: string): Promise<void>;
  actions?(accountId: string): Promise<IntegrationActionDescriptor[]>;
  preview?(input: WorkbenchAppPreviewInput): Promise<WorkbenchAppPreview>;
  snapshot(): Promise<WorkbenchAppsSnapshot>;
  configureProvider(input: { providerId: string; credential: string }): Promise<WorkbenchAppProvider>;
  connect(input: { providerId: string; toolkitId: string; label?: string }): Promise<{
    connectionId: string;
    authorizationUrl?: string;
    userCode?: string;
    expiresAt?: number;
  }>;
  complete(connectionId: string): Promise<WorkbenchConnectedAccount>;
  refresh(accountId: string): Promise<WorkbenchConnectedAccount>;
  reconnect(accountId: string): Promise<{
    connectionId: string;
    authorizationUrl?: string;
    userCode?: string;
    expiresAt?: number;
  }>;
  disconnect(accountId: string): Promise<WorkbenchConnectedAccount>;
}

function projectAccount(account: ReturnType<IntegrationRuntime['accounts']['require']>): WorkbenchConnectedAccount {
  return {
    accountId: account.accountId,
    providerId: account.providerId,
    toolkitId: account.toolkitId,
    label: account.label,
    status: account.status,
    health: account.health,
    scopes: [...account.scopes],
    lastCheckedAt: account.lastCheckedAt,
  };
}

export function createWorkbenchAppsPort(runtime: IntegrationRuntime): WorkbenchAppsPort {
  const scope = runtime.scope;

  const connect = async (input: {
    providerId: string; toolkitId: string; label?: string; reconnectAccountId?: string;
  }) => {
    const start = await runtime.actions.initiateConnection({
      providerId: input.providerId.trim().toLowerCase(),
      toolkitId: input.toolkitId.trim().toLowerCase(),
      ...scope,
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      ...(input.reconnectAccountId ? { reconnectAccountId: input.reconnectAccountId } : {}),
    });
    return {
      connectionId: start.connectionId,
      ...(start.authorizationUrl ? { authorizationUrl: start.authorizationUrl } : {}),
      ...(start.userCode ? { userCode: start.userCode } : {}),
      ...(start.expiresAt ? { expiresAt: start.expiresAt } : {}),
    };
  };

  return {
    pending: () => runtime.actions.listConnections(scope),
    resume: connectionId => runtime.actions.resumeConnection({ connectionId, ...scope }),
    cancel: connectionId => runtime.actions.cancelConnection({ connectionId, ...scope }),
    async actions(accountId) {
      const account = runtime.accounts.requireInScope(accountId, scope);
      runtime.accounts.resolve({ ...scope, providerId: account.providerId, toolkitId: account.toolkitId, accountId });
      return (await runtime.actions.discoverActions({ ...scope, providerId: account.providerId,
        toolkitId: account.toolkitId, limit: 100 })).actions;
    },
    async preview(input) {
      const account = runtime.accounts.requireInScope(input.accountId, scope);
      const actions = await runtime.actions.discoverActions({ ...scope, providerId: account.providerId,
        toolkitId: account.toolkitId, limit: 100 });
      const action = actions.actions.find(item => item.actionId === input.actionId);
      if (!action) throw new Error('App action is unavailable');
      const preview = await runtime.actions.preview({ ...input, ...scope, providerId: account.providerId,
        toolkitId: account.toolkitId, operation: action.operation, requestId: 'workbench-preview' });
      return { ...preview, account: projectAccount(account) };
    },
    async snapshot() {
      const providers: WorkbenchAppProvider[] = [];
      const toolkits: WorkbenchAppToolkit[] = [];
      for (const provider of runtime.providers.list()) {
        try {
          const health = await runtime.actions.providerHealth({ providerId: provider.id, ...scope });
          providers.push({
            id: provider.id,
            label: provider.label,
            health: health.state,
            ...(health.detail ? { detail: health.detail } : {}),
          });
          if (health.state !== 'not_configured' && health.state !== 'unavailable') {
            for (const toolkit of await runtime.actions.listToolkits({ providerId: provider.id, ...scope })) {
              toolkits.push({ providerId: provider.id, toolkitId: toolkit.toolkitId, label: toolkit.label });
            }
          }
        } catch (error) {
          providers.push({
            id: provider.id,
            label: provider.label,
            health: 'unavailable',
            detail: error instanceof Error ? error.message : 'Provider unavailable',
          });
        }
      }
      return {
        providers,
        toolkits,
        pendingConnections: runtime.actions.listConnections(scope),
        accounts: runtime.accounts.list({ ...scope, includeRevoked: true }).map(projectAccount),
        configuration: { workbench: true },
      };
    },
    async configureProvider(input) {
      const providerId = input.providerId.trim().toLowerCase();
      await runtime.actions.configureProvider({ providerId, credential: input.credential, ...scope });
      const provider = runtime.providers.require(providerId);
      const health = await runtime.actions.providerHealth({ providerId, ...scope });
      return {
        id: provider.id,
        label: provider.label,
        health: health.state,
        ...(health.detail ? { detail: health.detail } : {}),
      };
    },
    connect,
    async complete(connectionId) {
      return projectAccount(await runtime.actions.completeConnection({ connectionId, ...scope }));
    },
    async refresh(accountId) {
      return projectAccount(await runtime.actions.refreshAccount({ accountId, ...scope }));
    },
    async reconnect(accountId) {
      const account = runtime.accounts.require(accountId);
      if (account.ownerId !== scope.ownerId || account.workspaceId !== scope.workspaceId) {
        throw new Error('Connected account is outside the current workspace');
      }
      return connect({
        providerId: account.providerId,
        toolkitId: account.toolkitId,
        label: account.label,
        reconnectAccountId: account.accountId,
      });
    },
    async disconnect(accountId) {
      return projectAccount(await runtime.actions.disconnect({ accountId, ...scope }));
    },
  };
}
