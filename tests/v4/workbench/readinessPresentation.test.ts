import { describe, expect, it } from 'vitest';
import { buildSanitizedDiagnosticSummary } from '../../../dashboard-next/lib/workbenchProduct';
import type { SystemReadinessItem } from '../../../dashboard-next/lib/aidenClient';
import { presentReadinessItem } from '../../../dashboard-next/lib/readinessPresentation';

const permissionBlocked: SystemReadinessItem = {
  id: 'chat-provider', category: 'chat', title: 'Chat provider', state: 'needs_attention',
  detail: 'Permission required', configured: true, available: true, healthy: true,
  supported: true, authenticated: true, runtimeAvailable: true, permissionAvailable: false,
  validationAvailable: true, ready: false, reason: 'Permission required', recommendedAction: null,
  blocking: true, severity: 'warning', availableActions: [], checkedAt: 1,
};

describe('readiness explanations', () => {
  it.each([
    [{ state: 'checking' }, 'Checking'],
    [{ checkedAt: 0 }, 'Not checked'],
    [{ supported: false }, 'Unavailable'],
    [{ runtimeAvailable: false }, 'Needs prerequisite'],
    [{ permissionAvailable: true, authenticated: false }, 'Needs sign-in'],
    [{ permissionAvailable: true, state: 'degraded' }, 'Degraded'],
    [{ permissionAvailable: true, state: 'unavailable' }, 'Unavailable'],
    [{ configured: false, state: 'setup_available' }, 'Not configured'],
    [{ configured: false, state: 'setup_available', availableActions: ['review_browser_permission'] }, 'Needs permission'],
    [{ ready: true, state: 'ready' }, 'Needs permission'],
    [{ permissionAvailable: true, ready: true, state: 'ready' }, 'Ready'],
    [{ permissionAvailable: true, ready: false, state: 'ready' }, 'Needs attention'],
  ] as Array<[Partial<SystemReadinessItem>, string]>)('presents the actual blocking dimension %j', (change, label) => {
    expect(presentReadinessItem({ ...permissionBlocked, ...change }).label).toBe(label);
  });
  it('does not export a successful health probe as permission to use the capability', () => {
    const summary = buildSanitizedDiagnosticSummary({ runtimeVersion: 'fixture', connection: 'local',
      provider: 'fixture', model: 'fixture', executionAvailable: false,
      queue: { pending: 0, claimed: 0, inflight: 0, workerCount: 0 },
      readiness: { overall: 'needs_attention', items: [permissionBlocked], issues: [permissionBlocked], checkedAt: 1 },
    });
    expect(summary).toContain('Chat provider: needs permission');
    expect(summary).not.toContain('Chat provider: ready');
  });
});
