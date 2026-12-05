/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { runMigrations } from '../../../core/v4/daemon/db/migrations';
import { projectWorkbenchJob } from '../../../core/v4/workbench/projection';
import {
  IdempotencyConflictError,
  createJobEngine,
  type JobEngine,
} from '../../../core/v4/daemon/jobEngine';

let db: Database.Database;
let engine: JobEngine;

function seedInstance(instanceId = 'instance_test'): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO daemon_instances
       (instance_id, pid, hostname, started_at, last_heartbeat, version)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(instanceId, 1, 'localhost', now, now, '4.15.1');
}

function submit(overrides: Partial<Parameters<JobEngine['submitJob']>[0]> = {}) {
  return engine.submitJob({
    entryPoint: 'test',
    source: 'unit',
    sessionId: 'session_test',
    workspaceId: 'workspace_test',
    principalId: 'principal_test',
    instanceId: 'instance_test',
    idempotencyNamespace: 'test',
    idempotencyKey: 'submission_1',
    requestFingerprint: 'fingerprint_1',
    goal: 'Exercise the durable Job engine',
    ...overrides,
  });
}

function claimJob(admitted: ReturnType<typeof submit>, ownerId = 'owner_a') {
  const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId, ttlMs: 30_000 });
  if (!lease.acquired || lease.generation === undefined || !lease.fenceToken) {
    throw new Error(`test lease unavailable: ${lease.conflict ?? 'unknown'}`);
  }
  return {
    attemptId: admitted.attemptId,
    generation: lease.generation,
    fenceToken: lease.fenceToken,
  };
}

function recoverExpired(now: number) {
  return engine.recoverExpiredAttempts({
    now,
    instanceId: 'instance_test',
    producer: 'test-recovery',
    maxCrashes: 3,
  });
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  seedInstance();
  engine = createJobEngine({ db });
});

afterEach(() => {
  try { db.close(); } catch { /* already closed */ }
});

describe('Job admission', () => {
  it('projects the stored verification failure for the exact Job without exposing its envelope', () => {
    const admitted = submit();
    const other = submit({ idempotencyKey: 'other', requestFingerprint: 'other' });
    db.prepare('UPDATE tasks SET status = ?, terminal_outcome = ?, finish_reason = ?, terminal_at = ?, evidence = ? WHERE id = ?')
      .run('failed', 'verification_failed', 'stop', Date.now(), JSON.stringify({ failures: [{ reason: 'Browser action rejected: token=private-test-value' }], privateDetail: 'not-for-projection' }), admitted.jobId);
    const projection = projectWorkbenchJob(engine, { jobId: admitted.jobId });
    expect(projection?.receipt.summary).toBe('Browser action rejected: token: [redacted]');
    expect(projection?.receipt.status).toBe('failed');
    expect(JSON.stringify(projection)).not.toContain('not-for-projection');
    expect(JSON.stringify(projection)).not.toContain('private-test-value');
    expect(projectWorkbenchJob(engine, { jobId: other.jobId })?.receipt.summary).toBe('queued');
  });
  it('durably creates exactly one Job and Attempt before returning', () => {
    const admitted = submit();

    expect(admitted.reused).toBe(false);
    expect(admitted.jobId).toMatch(/^task_/);
    expect(admitted.attemptId).toMatch(/^attempt_/);
    expect(engine.getJob(admitted.jobId)).toMatchObject({
      id: admitted.jobId,
      status: 'queued',
      activeAttemptId: admitted.attemptId,
      stateVersion: 0,
    });
    expect(engine.getAttempt(admitted.attemptId)).toMatchObject({
      id: admitted.attemptId,
      jobId: admitted.jobId,
      status: 'queued',
      attemptNumber: 1,
      generation: 1,
    });
    expect(engine.listEvents(admitted.jobId, 0).map((event) => event.type)).toEqual([
      'job.submitted',
      'attempt.created',
    ]);
  });

  it('reuses the existing Job for the same idempotency key and fingerprint', () => {
    const first = submit();
    const duplicate = submit();

    expect(duplicate).toEqual({ ...first, reused: true });
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 1 });
  });

  it('rejects the same idempotency key with a different fingerprint', () => {
    submit();
    expect(() => submit({ requestFingerprint: 'different' })).toThrow(IdempotencyConflictError);
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 1 });
  });

  it('persists an internal idempotency key when the client supplies none', () => {
    const admitted = submit({ idempotencyKey: undefined });
    const row = db.prepare(
      'SELECT idempotency_key FROM tasks WHERE id = ?',
    ).get(admitted.jobId) as { idempotency_key: string };
    expect(row.idempotency_key).toMatch(/^internal_/);
  });
});

describe('transactional transitions', () => {
  it('commits Job state and its event together with compare-and-set versioning', () => {
    const admitted = submit();
    const authority = claimJob(admitted);
    const result = engine.transitionJob({
      jobId: admitted.jobId,
      ...authority,
      expectedStateVersion: 0,
      to: 'running',
      eventIdempotencyKey: 'job-running',
      producer: 'test',
    });

    expect(result).toMatchObject({ applied: true, stateVersion: 1 });
    expect(engine.getJob(admitted.jobId)).toMatchObject({ status: 'running', stateVersion: 1 });
    expect(engine.listEvents(admitted.jobId, 0).at(-1)).toMatchObject({
      type: 'job.running',
      jobSequence: 4,
    });
  });

  it('rolls back state when event append fails', () => {
    const admitted = submit();
    const authority = claimJob(admitted);
    db.exec(`
      CREATE TRIGGER reject_transition_event
      BEFORE INSERT ON run_events
      WHEN NEW.kind = 'job.running'
      BEGIN
        SELECT RAISE(ABORT, 'event rejected');
      END;
    `);

    expect(() => engine.transitionJob({
      jobId: admitted.jobId,
      ...authority,
      expectedStateVersion: 0,
      to: 'running',
      eventIdempotencyKey: 'job-running',
      producer: 'test',
    })).toThrow(/event rejected/);
    expect(engine.getJob(admitted.jobId)).toMatchObject({ status: 'queued', stateVersion: 0 });
    expect(engine.listEvents(admitted.jobId, 0)).toHaveLength(3);
  });

  it('rejects stale versions and never overwrites terminal truth', () => {
    const admitted = submit();
    const authority = claimJob(admitted);
    expect(engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: 0,
      generation: authority.generation,
      fenceToken: authority.fenceToken,
      to: 'running',
      eventIdempotencyKey: 'stale-attempt-version',
      producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'state_version' });
    expect(engine.transitionJob({
      jobId: admitted.jobId,
      ...authority,
      expectedStateVersion: 0,
      to: 'cancelled',
      eventIdempotencyKey: 'cancel',
      producer: 'test',
    }).applied).toBe(true);

    const stale = engine.transitionJob({
      jobId: admitted.jobId,
      ...authority,
      expectedStateVersion: 0,
      to: 'completed',
      eventIdempotencyKey: 'late-success',
      producer: 'test',
    });
    expect(stale).toMatchObject({ applied: false, conflict: 'terminal_state' });

    const terminal = engine.transitionJob({
      jobId: admitted.jobId,
      ...authority,
      expectedStateVersion: 1,
      to: 'completed',
      eventIdempotencyKey: 'late-success-2',
      producer: 'test',
    });
    expect(terminal).toMatchObject({ applied: false, conflict: 'terminal_state' });
    expect(engine.getJob(admitted.jobId)?.status).toBe('cancelled');
  });

  it('makes duplicate transition commands idempotent', () => {
    const admitted = submit();
    const authority = claimJob(admitted);
    const command = {
      jobId: admitted.jobId,
      ...authority,
      expectedStateVersion: 0,
      to: 'running' as const,
      eventIdempotencyKey: 'same-command',
      producer: 'test',
    };
    const first = engine.transitionJob(command);
    const duplicate = engine.transitionJob(command);

    expect(first.applied).toBe(true);
    expect(duplicate).toMatchObject({ applied: false, duplicate: true });
    expect(engine.listEvents(admitted.jobId, 0).filter((event) => event.type === 'job.running')).toHaveLength(1);
  });

  it('finalizes lifecycle, verification evidence, and its event in one transaction', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({
      attemptId: admitted.attemptId,
      ownerId: 'owner_a',
      ttlMs: 30_000,
    });
    engine.transitionJob({
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      expectedStateVersion: 0,
      to: 'running',
      eventIdempotencyKey: 'job-running',
      producer: 'test',
    });

    const result = engine.finalizeJob({
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      expectedStateVersion: 1,
      status: 'completed',
      outcome: 'completed_unverified',
      finishReason: 'stop',
      evidence: { version: 1, verdict: 'unverified' },
      jobCard: { filesTouched: ['result.txt'] },
      eventIdempotencyKey: 'job-finalized',
      producer: 'test',
    });

    expect(result).toMatchObject({ applied: true, stateVersion: 2 });
    expect(engine.getJob(admitted.jobId)).toMatchObject({
      status: 'completed',
      terminalOutcome: 'completed_unverified',
      finishReason: 'stop',
    });
    expect(db.prepare('SELECT evidence, files_touched FROM tasks WHERE id = ?').get(admitted.jobId)).toEqual({
      evidence: JSON.stringify({
        version: 1,
        verdict: 'unverified',
        durableExecution: {
          jobId: admitted.jobId,
          attemptId: admitted.attemptId,
          generation: lease.generation,
          toolCallIds: [],
        },
      }),
      files_touched: JSON.stringify(['result.txt']),
    });
    expect(engine.listEvents(admitted.jobId, 0).at(-1)?.type).toBe('job.finalized');
  });

  it('rejects stale evidence and completion from a reclaimed Attempt fence', () => {
    const admitted = submit();
    const base = Date.now();
    const first = engine.claimAttempt({
      attemptId: admitted.attemptId,
      ownerId: 'owner_a',
      ttlMs: 10,
      now: base,
    });
    engine.transitionJob({
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: first.generation!,
      fenceToken: first.fenceToken!,
      expectedStateVersion: 0,
      to: 'running',
      eventIdempotencyKey: 'stale-job-running',
      producer: 'test',
      now: base,
    });
    const recovery = recoverExpired(base + 11)[0]!;
    const reclaimed = engine.claimAttempt({
      attemptId: recovery.recoveryAttemptId!,
      ownerId: 'owner_b',
      ttlMs: 30_000,
      now: base + 11,
    });
    expect(reclaimed).toMatchObject({ acquired: true, generation: 2 });

    const stale = engine.finalizeJob({
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: first.generation!,
      fenceToken: first.fenceToken!,
      expectedStateVersion: 1,
      status: 'completed',
      outcome: 'verified',
      finishReason: 'stop',
      evidence: { verdict: 'verified', stale: true },
      eventIdempotencyKey: 'stale-job-finalized',
      producer: 'test',
    });

    expect(stale).toMatchObject({ applied: false, conflict: 'stale_fence' });
    expect(engine.getJob(admitted.jobId)).toMatchObject({ status: 'recovering', activeAttemptId: recovery.recoveryAttemptId });
    expect(db.prepare('SELECT evidence FROM tasks WHERE id = ?').get(admitted.jobId)).toEqual({ evidence: null });
    expect(engine.listEvents(admitted.jobId).some((event) => event.idempotencyKey === 'stale-job-finalized')).toBe(false);
  });

  it('lets cancellation win atomically and rejects the late worker result', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    const attemptRunning = engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: lease.stateVersion!,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      to: 'running',
      eventIdempotencyKey: 'cancel-race-attempt-running',
      producer: 'test',
    });
    engine.transitionJob({
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      expectedStateVersion: 0,
      to: 'running',
      eventIdempotencyKey: 'cancel-race-job-running',
      producer: 'test',
    });

    expect(engine.cancelJob({
      jobId: admitted.jobId,
      reason: 'user_cancelled',
      producer: 'test',
      eventIdempotencyKey: 'cancel-race-winner',
    })).toMatchObject({ applied: true, stateVersion: 2 });
    expect(engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: attemptRunning.stateVersion!,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      to: 'succeeded',
      eventIdempotencyKey: 'cancel-race-late-attempt',
      producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'terminal_state' });
    expect(engine.finalizeJob({
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      expectedStateVersion: 1,
      status: 'completed',
      outcome: 'verified',
      finishReason: 'stop',
      evidence: { stale: true },
      eventIdempotencyKey: 'cancel-race-late-job',
      producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'terminal_state' });
    expect(engine.getJob(admitted.jobId)).toMatchObject({ status: 'cancelled', terminalOutcome: 'cancelled' });
    expect(engine.getAttempt(admitted.attemptId)?.status).toBe('cancelled');
  });
});

describe('Attempt leases and fencing', () => {
  it('allows only one owner to claim an Attempt', () => {
    const admitted = submit();
    const first = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    const second = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_b', ttlMs: 30_000 });

    expect(first.acquired).toBe(true);
    expect(first.leaseId).toMatch(/^lease_/);
    expect(first.fenceToken).toMatch(/^fence_/);
    expect(second).toMatchObject({ acquired: false, conflict: 'lease_held' });
  });

  it('rejects stale fence writes after lease expiry and reclaim', () => {
    const admitted = submit();
    const first = engine.claimAttempt({
      attemptId: admitted.attemptId,
      ownerId: 'owner_a',
      ttlMs: 10,
      now: 1_000,
    });
    const recovery = recoverExpired(1_011)[0]!;
    const reclaimed = engine.claimAttempt({
      attemptId: recovery.recoveryAttemptId!,
      ownerId: 'owner_b',
      ttlMs: 10_000,
      now: 1_011,
    });
    expect(reclaimed).toMatchObject({ acquired: true, generation: 2 });

    const stale = engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: first.stateVersion!,
      generation: first.generation!,
      fenceToken: first.fenceToken!,
      to: 'succeeded',
      eventIdempotencyKey: 'stale-success',
      producer: 'test',
    });
    expect(stale).toMatchObject({ applied: false, conflict: 'terminal_state' });
    expect(engine.getAttempt(admitted.attemptId)?.generation).toBe(1);
    expect(engine.getAttempt(recovery.recoveryAttemptId!)?.generation).toBe(2);
  });

  it('creates a new Attempt for recovery instead of resurrecting a terminal Attempt', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    expect(engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: lease.stateVersion!,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      to: 'failed',
      eventIdempotencyKey: 'attempt-failed',
      producer: 'test',
    }).applied).toBe(true);

    const recovery = engine.createRecoveryAttempt({
      jobId: admitted.jobId,
      recoveryOfAttemptId: admitted.attemptId,
      instanceId: 'instance_test',
      triggerReason: 'retry',
      eventIdempotencyKey: 'attempt-recovery',
      producer: 'test',
    });
    expect(recovery.attemptId).not.toBe(admitted.attemptId);
    expect(recovery).toMatchObject({ attemptNumber: 2, generation: 2 });
    expect(engine.getAttempt(admitted.attemptId)?.status).toBe('failed');
    expect(engine.getJob(admitted.jobId)).toMatchObject({
      activeAttemptId: recovery.attemptId,
      status: 'recovering',
      stateVersion: 1,
    });
  });
});

describe('ToolCall and SideEffect identity', () => {
  it('distinguishes a never-admitted ToolCall from stale Attempt authority', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });

    expect(engine.attachToolVerification({
      toolCallId: 'tool_call_never_admitted',
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      verificationRef: 'tool-verification:sha256:missing',
      producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'not_found' });

    expect(engine.attachToolVerification({
      toolCallId: 'tool_call_never_admitted',
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: 'stale-fence-token',
      verificationRef: 'tool-verification:sha256:stale',
      producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'stale_fence' });
  });

  const effect = {
    classification: 'reconcilable_mutation' as const,
    kind: 'filesystem.write',
    target: 'C:/workspace/result.txt',
    retrySafety: 'reconcile_before_retry' as const,
    idempotencySupported: true,
    idempotencyKey: 'effect-idem-1',
    reconciliationSupported: true,
    verificationSupported: true,
    approvalRequirement: 'policy' as const,
    approvalState: 'pending' as const,
    sensitiveFields: ['content', 'apiKey'],
    redactionRules: ['digest_arguments', 'omit_sensitive_values'],
    trusted: true,
  };

  it('persists a secret-free requested Effect and approval state before execution starts', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    const prepared = engine.prepareToolCall({
      toolCallId: 'tool_call_requested',
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      toolName: 'file_write',
      normalizedArgsDigest: 'digest-secret-not-present',
      riskTier: 'caution',
      mutates: true,
      effect,
      producer: 'test',
    });

    expect(prepared).toMatchObject({ applied: true, effectId: 'side_effect:tool_call_requested' });
    const row = db.prepare('SELECT * FROM side_effect_ledger WHERE tool_call_id = ?')
      .get('tool_call_requested') as Record<string, unknown>;
    expect(row).toMatchObject({
      effect_state: 'requested',
      approval_state: 'pending',
      effect_classification: 'reconcilable_mutation',
      effect_kind: 'filesystem.write',
      retry_safety: 'reconcile_before_retry',
      target: 'C:/workspace/result.txt',
      idempotency_key: 'effect-idem-1',
      reconciliation_supported: 1,
      verification_supported: 1,
    });
    expect(JSON.stringify(row)).not.toContain('apiKey-value');

    expect(engine.resolveToolCallApproval({
      toolCallId: 'tool_call_requested',
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      state: 'approved',
      approvalId: 'approval_exact',
      actionDigest: 'action_exact',
      producer: 'test',
    }).applied).toBe(true);
    expect(db.prepare(
      'SELECT approval_state, approval_id, action_digest FROM side_effect_ledger WHERE tool_call_id = ?',
    ).get('tool_call_requested')).toEqual({
      approval_state: 'approved', approval_id: 'approval_exact', action_digest: 'action_exact',
    });
  });

  it('does not create or execute a second Effect for one Job idempotency key', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    const base = {
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      toolName: 'file_write',
      normalizedArgsDigest: 'same-digest',
      riskTier: 'caution',
      mutates: true,
      effect,
      producer: 'test',
    };

    expect(engine.prepareToolCall({ ...base, toolCallId: 'tool_call_idem_1' })).toMatchObject({ applied: true });
    expect(engine.prepareToolCall({ ...base, toolCallId: 'tool_call_idem_2' })).toMatchObject({
      applied: false,
      duplicate: true,
      existingToolCallId: 'tool_call_idem_1',
    });
    expect(db.prepare(
      'SELECT COUNT(*) AS count FROM side_effect_ledger WHERE job_id = ? AND idempotency_key = ?',
    ).get(admitted.jobId, effect.idempotencyKey)).toEqual({ count: 1 });
  });

  it('persists prepared, started, and committed mutating execution under the active fence', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: lease.stateVersion!,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      to: 'running',
      eventIdempotencyKey: 'attempt-running',
      producer: 'test',
    });

    expect(engine.prepareToolCall({
      toolCallId: 'tool_call_1',
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      toolName: 'file_write',
      normalizedArgsDigest: 'digest_1',
      riskTier: 'caution',
      mutates: true,
      effect: { ...effect, approvalState: 'not_required' },
      producer: 'test',
    }).applied).toBe(true);
    expect(engine.startToolCall({
      toolCallId: 'tool_call_1',
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      producer: 'test',
    }).applied).toBe(true);
    expect(engine.completeToolCall({
      toolCallId: 'tool_call_1',
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      state: 'completed',
      sideEffectState: 'committed',
      resultRef: 'tool-result:sha256:result',
      producer: 'test',
    }).applied).toBe(true);

    expect(engine.attachToolVerification({
      toolCallId: 'tool_call_1',
      attemptId: admitted.attemptId,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      verificationRef: 'tool-verification:sha256:verification',
      producer: 'test',
    }).applied).toBe(true);

    expect(db.prepare(
      'SELECT state, side_effect_id, result_ref, verification_ref FROM tool_calls WHERE tool_call_id = ?',
    ).get('tool_call_1')).toMatchObject({
      state: 'completed',
      side_effect_id: 'side_effect:tool_call_1',
      result_ref: 'tool-result:sha256:result',
      verification_ref: 'tool-verification:sha256:verification',
    });
    expect(db.prepare('SELECT effect_state FROM side_effect_ledger WHERE tool_call_id = ?').get('tool_call_1')).toEqual({
      effect_state: 'committed',
    });
    expect(engine.listEvents(admitted.jobId).map((event) => event.type)).toEqual(expect.arrayContaining([
      'tool_call.prepared',
      'effect.requested',
      'tool_call.started',
      'effect.started',
      'tool_call.completed',
      'effect.result_received',
      'effect.succeeded',
    ]));
  });

  it('rejects a stale ToolCall result after the Attempt is reclaimed', () => {
    const admitted = submit();
    const base = Date.now();
    const first = engine.claimAttempt({
      attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 10, now: base,
    });
    engine.prepareToolCall({
      toolCallId: 'tool_call_stale',
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      generation: first.generation!,
      fenceToken: first.fenceToken!,
      toolName: 'file_write',
      normalizedArgsDigest: 'digest_stale',
      riskTier: 'caution',
      mutates: true,
      effect: { ...effect, idempotencyKey: 'effect-stale', approvalState: 'not_required' },
      producer: 'test',
    });
    recoverExpired(base + 11);

    expect(engine.completeToolCall({
      toolCallId: 'tool_call_stale',
      attemptId: admitted.attemptId,
      generation: first.generation!,
      fenceToken: first.fenceToken!,
      state: 'completed',
      sideEffectState: 'committed',
      producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'stale_fence' });
    expect(db.prepare('SELECT state FROM tool_calls WHERE tool_call_id = ?').get('tool_call_stale')).toEqual({ state: 'prepared' });
  });

  it('rejects authoritative writes after the active lease expires', () => {
    const admitted = submit();
    const base = Date.now();
    const lease = engine.claimAttempt({
      attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 10, now: base,
    });

    expect(engine.transitionAttempt({
      attemptId: admitted.attemptId,
      expectedStateVersion: lease.stateVersion!,
      generation: lease.generation!,
      fenceToken: lease.fenceToken!,
      to: 'running',
      eventIdempotencyKey: 'expired-write',
      producer: 'test',
      now: base + 11,
    })).toMatchObject({ applied: false, conflict: 'lease_expired' });
  });

  it('records append-only Effect reconciliation and rejects a stale Job version', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    engine.prepareToolCall({
      toolCallId: 'tool_reconcile', jobId: admitted.jobId, attemptId: admitted.attemptId,
      generation: lease.generation!, fenceToken: lease.fenceToken!, toolName: 'file_write',
      normalizedArgsDigest: 'digest_reconcile', riskTier: 'caution', mutates: true,
      effect: { ...effect, idempotencyKey: 'effect-reconcile', approvalState: 'not_required' }, producer: 'test',
    });
    engine.startToolCall({
      toolCallId: 'tool_reconcile', attemptId: admitted.attemptId,
      generation: lease.generation!, fenceToken: lease.fenceToken!, producer: 'test',
    });
    engine.completeToolCall({
      toolCallId: 'tool_reconcile', attemptId: admitted.attemptId,
      generation: lease.generation!, fenceToken: lease.fenceToken!, state: 'unknown',
      sideEffectState: 'unknown', producer: 'test',
    });

    const jobVersion = engine.getJob(admitted.jobId)!.stateVersion;
    expect(engine.recordEffectReconciliation({
      effectId: 'side_effect:tool_reconcile', expectedJobStateVersion: jobVersion + 1,
      outcome: 'occurred', confidence: 'high', evidence: { exists: true, contentSha256: 'digest' },
      retryRecommendation: 'do_not_retry', humanResolutionRequired: false,
      producer: 'test', idempotencyKey: 'reconcile-stale',
    })).toMatchObject({ applied: false, conflict: 'state_version' });

    expect(engine.recordEffectReconciliation({
      effectId: 'side_effect:tool_reconcile', expectedJobStateVersion: jobVersion,
      outcome: 'unknown', confidence: 'low', evidence: { exists: true },
      retryRecommendation: 'human_review', humanResolutionRequired: true,
      producer: 'test', idempotencyKey: 'reconcile-1', now: 1_000,
    }).applied).toBe(true);
    expect(engine.recordEffectReconciliation({
      effectId: 'side_effect:tool_reconcile', expectedJobStateVersion: jobVersion,
      outcome: 'occurred', confidence: 'high', evidence: { contentSha256: 'digest' },
      retryRecommendation: 'do_not_retry', humanResolutionRequired: false,
      producer: 'test', idempotencyKey: 'reconcile-2', now: 1_000,
    }).applied).toBe(true);

    expect(engine.listEffectReconciliations('side_effect:tool_reconcile')).toMatchObject([
      { outcome: 'unknown', humanResolutionRequired: true },
      { outcome: 'occurred', humanResolutionRequired: false },
    ]);
    expect(db.prepare('SELECT effect_state, reconciliation_outcome FROM side_effect_ledger WHERE key = ?')
      .get('side_effect:tool_reconcile')).toEqual({ effect_state: 'committed', reconciliation_outcome: 'occurred' });
  });

  it('reuses the trusted idempotency identity only after did-not-occur reconciliation', () => {
    const admitted = submit();
    const first = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 10, now: 100 });
    const sharedEffect = { ...effect, idempotencyKey: 'effect-retry-same', approvalState: 'not_required' as const };
    engine.prepareToolCall({
      toolCallId: 'tool_retry_first', jobId: admitted.jobId, attemptId: admitted.attemptId,
      generation: first.generation!, fenceToken: first.fenceToken!, toolName: 'file_write',
      normalizedArgsDigest: 'same-digest', riskTier: 'caution', mutates: true,
      effect: sharedEffect, producer: 'test', now: 101,
    });
    engine.startToolCall({
      toolCallId: 'tool_retry_first', attemptId: admitted.attemptId,
      generation: first.generation!, fenceToken: first.fenceToken!, producer: 'test', now: 102,
    });
    recoverExpired(111);
    const version = engine.getJob(admitted.jobId)!.stateVersion;
    engine.recordEffectReconciliation({
      effectId: 'side_effect:tool_retry_first', expectedJobStateVersion: version,
      outcome: 'did_not_occur', confidence: 'high', evidence: { exists: false },
      retryRecommendation: 'retry_same_identity', humanResolutionRequired: false,
      producer: 'test', idempotencyKey: 'did-not-occur', now: 112,
    });
    const recovered = engine.createRecoveryAttempt({
      jobId: admitted.jobId, recoveryOfAttemptId: admitted.attemptId,
      instanceId: 'instance_test', triggerReason: 'effect_reconciled',
      producer: 'test', eventIdempotencyKey: 'resume-after-reconcile',
    });
    const second = engine.claimAttempt({ attemptId: recovered.attemptId, ownerId: 'owner_b', ttlMs: 30_000, now: 114 });

    expect(engine.prepareToolCall({
      toolCallId: 'tool_retry_second', jobId: admitted.jobId, attemptId: recovered.attemptId,
      generation: second.generation!, fenceToken: second.fenceToken!, toolName: 'file_write',
      normalizedArgsDigest: 'same-digest', riskTier: 'caution', mutates: true,
      effect: sharedEffect, producer: 'test', now: 115,
    })).toMatchObject({ applied: true, effectId: 'side_effect:tool_retry_first' });
    expect(db.prepare('SELECT COUNT(*) AS count FROM side_effect_ledger WHERE job_id = ?')
      .get(admitted.jobId)).toEqual({ count: 1 });
  });

  it('does not finalize a Job as completed while an Effect requires reconciliation', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    engine.transitionJob({
      jobId: admitted.jobId, attemptId: admitted.attemptId, generation: lease.generation!,
      fenceToken: lease.fenceToken!, expectedStateVersion: 0, to: 'running',
      eventIdempotencyKey: 'job-running-reconcile-cap', producer: 'test',
    });
    engine.prepareToolCall({
      toolCallId: 'tool_unresolved_cap', jobId: admitted.jobId, attemptId: admitted.attemptId,
      generation: lease.generation!, fenceToken: lease.fenceToken!, toolName: 'file_write',
      normalizedArgsDigest: 'digest-cap', riskTier: 'caution', mutates: true,
      effect: { ...effect, idempotencyKey: 'effect-cap', approvalState: 'not_required' }, producer: 'test',
    });
    engine.startToolCall({
      toolCallId: 'tool_unresolved_cap', attemptId: admitted.attemptId,
      generation: lease.generation!, fenceToken: lease.fenceToken!, producer: 'test',
    });
    engine.completeToolCall({
      toolCallId: 'tool_unresolved_cap', attemptId: admitted.attemptId,
      generation: lease.generation!, fenceToken: lease.fenceToken!, state: 'unknown',
      sideEffectState: 'unknown', producer: 'test',
    });
    db.prepare('UPDATE side_effect_ledger SET reconciliation_required = 1 WHERE tool_call_id = ?')
      .run('tool_unresolved_cap');

    expect(engine.finalizeJob({
      jobId: admitted.jobId, attemptId: admitted.attemptId, generation: lease.generation!,
      fenceToken: lease.fenceToken!, expectedStateVersion: 1, status: 'completed',
      outcome: 'verified', finishReason: 'done', evidence: {},
      eventIdempotencyKey: 'invalid-completion', producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'illegal_transition' });
    expect(engine.getJob(admitted.jobId)?.status).toBe('running');
  });
});

describe('Job queries', () => {
  it('lists Jobs by session and status without exposing a second authority', () => {
    const first = submit({ sessionId: 'session_a' });
    submit({ sessionId: 'session_b', idempotencyKey: 'submission_2', requestFingerprint: 'fingerprint_2' });

    expect(engine.listJobs({ sessionId: 'session_a', status: 'queued' }).map((job) => job.id)).toEqual([
      first.jobId,
    ]);
  });

  it('filters durable Jobs by entry point and terminal state before applying the limit', () => {
    for (let index = 0; index < 100; index += 1) {
      submit({
        entryPoint: 'daemon',
        sessionId: `old_${index}`,
        idempotencyKey: `old_${index}`,
        requestFingerprint: `old_${index}`,
      });
    }
    const workbench = submit({
      entryPoint: 'workbench',
      sessionId: 'workbench_live',
      idempotencyKey: 'workbench_live',
      requestFingerprint: 'workbench_live',
    });
    expect(engine.listJobs({ entryPoint: 'workbench', terminal: false, limit: 10 }).map((job) => job.id))
      .toEqual([workbench.jobId]);
  });
});

describe('Durable child Job contracts', () => {
  it('blocks parent completion until two required child results are durably attributed', () => {
    const parent = submit();
    const parentLease = claimJob(parent);
    engine.transitionAttempt({
      attemptId: parent.attemptId, expectedStateVersion: 1, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, to: 'running', eventIdempotencyKey: 'parent-running-attempt', producer: 'test',
    });
    engine.transitionJob({
      jobId: parent.jobId, attemptId: parent.attemptId, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, expectedStateVersion: 0, to: 'running',
      eventIdempotencyKey: 'parent-running-job', producer: 'test',
    });
    const children = ['one', 'two'].map((key) => submit({
      idempotencyKey: `child-${key}`,
      requestFingerprint: `child-${key}`,
      sessionId: `child-session-${key}`,
      parentJobId: parent.jobId,
      rootJobId: parent.jobId,
      goal: `child ${key}`,
      childContract: {
        workerId: `worker-${key}`,
        capabilities: ['files'],
        allowedResources: { cwd: 'workspace' },
        budget: { maxIterations: 2 },
      },
    }));

    expect(engine.listChildContracts(parent.jobId)).toHaveLength(2);
    expect(engine.finalizeJob({
      jobId: parent.jobId, attemptId: parent.attemptId, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, expectedStateVersion: 1, status: 'completed',
      outcome: 'verified', finishReason: 'done', evidence: {},
      eventIdempotencyKey: 'parent-too-early', producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'illegal_transition' });

    for (const child of children) {
      const lease = claimJob(child, `owner-${child.jobId}`);
      engine.transitionAttempt({
        attemptId: child.attemptId, expectedStateVersion: 1, generation: lease.generation,
        fenceToken: lease.fenceToken, to: 'running', eventIdempotencyKey: `child-attempt-running-${child.jobId}`, producer: 'test',
      });
      engine.transitionJob({
        jobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
        fenceToken: lease.fenceToken, expectedStateVersion: 0, to: 'running',
        eventIdempotencyKey: `child-job-running-${child.jobId}`, producer: 'test',
      });
      expect(engine.recordChildResult({
        childJobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
        fenceToken: lease.fenceToken, status: 'completed', evidence: { observed: true },
        evidenceHandles: [{ kind: 'path', value: child.jobId }], producer: 'test',
        idempotencyKey: `child-result-${child.jobId}`,
      }).applied).toBe(true);
      engine.transitionAttempt({
        attemptId: child.attemptId, expectedStateVersion: 2, generation: lease.generation,
        fenceToken: lease.fenceToken, to: 'succeeded', eventIdempotencyKey: `child-attempt-done-${child.jobId}`, producer: 'test',
      });
      expect(engine.finalizeJob({
        jobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
        fenceToken: lease.fenceToken, expectedStateVersion: 1, status: 'completed',
        outcome: 'verified', finishReason: 'done', evidence: {},
        eventIdempotencyKey: `child-job-done-${child.jobId}`, producer: 'test',
      }).applied).toBe(true);
    }

    const recorded = engine.listChildContracts(parent.jobId);
    expect(recorded.map((child) => child.resultStatus)).toEqual(['completed', 'completed']);
    expect(recorded.every((child) => child.evidenceHandles.length === 1)).toBe(true);
    expect(engine.finalizeJob({
      jobId: parent.jobId, attemptId: parent.attemptId, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, expectedStateVersion: 1, status: 'completed',
      outcome: 'verified', finishReason: 'done', evidence: { children: recorded.map((child) => child.childJobId) },
      eventIdempotencyKey: 'parent-after-children', producer: 'test',
    }).applied).toBe(true);
  });

  it('rejects a late child result after the parent is cancelled', () => {
    const parent = submit();
    const child = submit({
      idempotencyKey: 'late-child', requestFingerprint: 'late-child', parentJobId: parent.jobId,
      rootJobId: parent.jobId, childContract: {
        workerId: 'worker-late', capabilities: [], allowedResources: {}, budget: {},
      },
    });
    const lease = claimJob(child, 'child-owner');
    expect(engine.cancelJob({
      jobId: parent.jobId, reason: 'cancelled', producer: 'test', eventIdempotencyKey: 'cancel-parent',
    }).applied).toBe(true);
    expect(engine.recordChildResult({
      childJobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
      fenceToken: lease.fenceToken, status: 'completed', evidence: {}, evidenceHandles: [],
      producer: 'test', idempotencyKey: 'late-result',
    })).toMatchObject({ applied: false, conflict: 'terminal_state' });
  });

  it('records one denial receipt, rejects stale denial and never starts the denied Effect', () => {
    const admitted = submit();
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'owner_a', ttlMs: 30_000 });
    const identity = { attemptId: admitted.attemptId, generation: lease.generation!, fenceToken: lease.fenceToken!, producer: 'test' };
    engine.prepareToolCall({ ...identity, jobId: admitted.jobId, toolCallId: 'denied-once', toolName: 'file_write',
      normalizedArgsDigest: 'exact-action', riskTier: 'caution', mutates: true,
      effect: { classification: 'reconcilable_mutation', kind: 'filesystem.write', target: '/workspace/denied.txt',
        retrySafety: 'reconcile_before_retry', idempotencySupported: true, idempotencyKey: 'denied-action',
        reconciliationSupported: true, verificationSupported: true, approvalRequirement: 'policy',
        approvalState: 'pending', sensitiveFields: ['content'], redactionRules: ['omit_sensitive_values'], trusted: true } });
    const command = { ...identity, toolCallId: 'denied-once', state: 'denied' as const };
    expect(engine.resolveToolCallApproval({ ...command, fenceToken: 'stale' })).toMatchObject({ conflict: 'stale_fence' });
    expect(engine.resolveToolCallApproval(command).applied).toBe(true);
    expect(engine.resolveToolCallApproval(command).duplicate).toBe(true);
    expect(engine.startToolCall({ ...identity, toolCallId: 'denied-once' })).toMatchObject({ conflict: 'illegal_transition' });
    expect(engine.proof.listEvidence(admitted.jobId)).toHaveLength(1);
    expect(engine.listEffectReconciliations('side_effect:denied-once')).toHaveLength(1);
    expect(engine.listEffectsRequiringReconciliation(admitted.jobId)).toEqual([]);
    expect(db.prepare('SELECT started_at FROM tool_calls WHERE tool_call_id=?').get('denied-once')).toEqual({ started_at: null });
  });

  it('rejects clean parent completion when a required child failed verification', () => {
    const parent = submit({
      idempotencyKey: 'parent-required-child-failure',
      requestFingerprint: 'parent-required-child-failure',
    });
    const parentLease = claimJob(parent, 'parent-owner');
    engine.transitionAttempt({
      attemptId: parent.attemptId, expectedStateVersion: 1, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, to: 'running', eventIdempotencyKey: 'parent-attempt-running-failed-child', producer: 'test',
    });
    engine.transitionJob({
      jobId: parent.jobId, attemptId: parent.attemptId, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, expectedStateVersion: 0, to: 'running',
      eventIdempotencyKey: 'parent-job-running-failed-child', producer: 'test',
    });
    const child = submit({
      idempotencyKey: 'required-child-verification-failed',
      requestFingerprint: 'required-child-verification-failed',
      sessionId: 'required-child-verification-failed',
      parentJobId: parent.jobId,
      rootJobId: parent.jobId,
      childContract: {
        workerId: 'automation-occurrence-test',
        capabilities: [],
        allowedResources: {},
        budget: {},
      },
    });
    const childLease = claimJob(child, 'child-owner');
    engine.transitionAttempt({
      attemptId: child.attemptId, expectedStateVersion: 1, generation: childLease.generation,
      fenceToken: childLease.fenceToken, to: 'running', eventIdempotencyKey: 'failed-child-attempt-running', producer: 'test',
    });
    engine.transitionJob({
      jobId: child.jobId, attemptId: child.attemptId, generation: childLease.generation,
      fenceToken: childLease.fenceToken, expectedStateVersion: 0, to: 'running',
      eventIdempotencyKey: 'failed-child-job-running', producer: 'test',
    });
    expect(engine.recordChildResult({
      childJobId: child.jobId, attemptId: child.attemptId, generation: childLease.generation,
      fenceToken: childLease.fenceToken, status: 'failed',
      evidence: { verdict: 'verification_failed' }, evidenceHandles: [], producer: 'test',
      idempotencyKey: 'failed-child-result',
    }).applied).toBe(true);
    engine.transitionAttempt({
      attemptId: child.attemptId, expectedStateVersion: 2, generation: childLease.generation,
      fenceToken: childLease.fenceToken, to: 'failed', eventIdempotencyKey: 'failed-child-attempt-terminal', producer: 'test',
    });
    expect(engine.finalizeJob({
      jobId: child.jobId, attemptId: child.attemptId, generation: childLease.generation,
      fenceToken: childLease.fenceToken, expectedStateVersion: 1, status: 'failed',
      outcome: 'verification_failed', finishReason: 'verification_failed', evidence: {},
      eventIdempotencyKey: 'failed-child-job-terminal', producer: 'test',
    }).applied).toBe(true);

    expect(engine.finalizeJob({
      jobId: parent.jobId, attemptId: parent.attemptId, generation: parentLease.generation,
      fenceToken: parentLease.fenceToken, expectedStateVersion: 1, status: 'completed',
      outcome: 'verified', finishReason: 'stop', evidence: { claimedChildSuccess: true },
      eventIdempotencyKey: 'parent-must-not-complete-over-failed-child', producer: 'test',
    })).toMatchObject({ applied: false, conflict: 'illegal_transition' });
    expect(engine.getJob(parent.jobId)?.status).toBe('running');
  });
});
