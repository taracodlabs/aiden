/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../../core/v4/daemon/db/migrations';
import { createJobEngine, type AdmissionResult, type JobEngine } from '../../../core/v4/daemon/jobEngine';
import {
  createActionAuthority,
  normalizeExecutionPlan,
  type ActionAuthority,
  type PolicySnapshotInput,
} from '../../../core/v4/actionAuthority';

describe('final action and durable Approval authority', () => {
  let db: Database.Database;
  let jobs: JobEngine;
  let actions: ActionAuthority;
  let admission: AdmissionResult;
  let fenceToken: string;
  const policy: PolicySnapshotInput = {
    trustLevel: 'Assistant',
    autonomyPolicy: 'ask_for_mutations',
    approvalMode: 'smart',
    toolMetadataVersion: '1',
    sandboxPolicy: { roots: ['C:/workspace'], deny: ['C:/Windows'] },
    networkPolicy: { allow: ['example.test'] },
    pluginGrants: [],
    mcpGrants: [],
    workspaceOverrides: {},
    jobOverrides: {},
  };

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    db.prepare(
      `INSERT INTO daemon_instances (instance_id, pid, hostname, started_at, last_heartbeat, version)
       VALUES ('instance-1', 1, 'test', 1, 1, 'test')`,
    ).run();
    jobs = createJobEngine({ db });
    admission = jobs.submitJob({
      entryPoint: 'interactive',
      source: 'test',
      sessionId: 'session-1',
      instanceId: 'instance-1',
      idempotencyNamespace: 'test',
      idempotencyKey: 'job-approval',
      goal: 'approval test',
    });
    const lease = jobs.claimAttempt({ attemptId: admission.attemptId, ownerId: 'test', ttlMs: 60_000 });
    fenceToken = lease.fenceToken!;
    const attemptRunning = jobs.transitionAttempt({
      attemptId: admission.attemptId,
      expectedStateVersion: lease.stateVersion!,
      generation: 1,
      fenceToken,
      to: 'running',
      eventIdempotencyKey: 'approval-attempt-running',
      producer: 'test',
    });
    jobs.transitionJob({
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      expectedStateVersion: 0,
      to: 'running',
      eventIdempotencyKey: 'approval-job-running',
      producer: 'test',
    });
    expect(attemptRunning.applied).toBe(true);
    actions = createActionAuthority({ db, jobEngine: jobs });
  });

  afterEach(() => db.close());

  it('normalizes transformed arguments before producing the action digest', () => {
    const first = normalizeExecutionPlan({
      toolName: 'shell_exec',
      args: { command: 'echo one', cwd: 'C:/workspace/.' },
      cwd: 'C:/workspace',
      mutates: true,
      riskTier: 'caution',
      policy,
    });
    const transformed = normalizeExecutionPlan({
      toolName: 'shell_exec',
      args: { command: 'echo two', cwd: 'C:/workspace/.' },
      cwd: 'C:/workspace',
      mutates: true,
      riskTier: 'caution',
      policy,
    });
    expect(first.plan.cwd).toMatch(/workspace$/i);
    expect(first.plan.executable).toBeTruthy();
    expect(first.actionDigest).not.toBe(transformed.actionDigest);
    expect(first.policySnapshot.digest).toBe(transformed.policySnapshot.digest);
  });

  it('binds affected paths to their canonical symlink or junction target', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiden-action-'));
    const target = path.join(root, 'target');
    const link = path.join(root, 'link');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const normalized = normalizeExecutionPlan({
        toolName: 'file_write',
        args: { path: path.join(link, 'result.txt') },
        cwd: root,
        mutates: true,
        riskTier: 'caution',
        policy,
      });
      expect(normalized.plan.affectedResources).toEqual([
        path.join(fs.realpathSync.native(target), 'result.txt'),
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('binds approval to exact Job, Attempt, generation, ToolCall, plan, and policy', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write',
      args: { path: 'result.txt', content: 'ok' },
      cwd: 'C:/workspace',
      mutates: true,
      riskTier: 'caution',
      policy,
    });
    const prepared = jobs.prepareToolCall({
      toolCallId: 'tool-call-1', jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken, toolName: 'file_write', normalizedArgsDigest: 'fixture-digest',
      riskTier: 'caution', mutates: true, producer: 'test',
      effect: {
        classification: 'reconcilable_mutation', kind: 'filesystem.write', target: 'result.txt',
        retrySafety: 'reconcile_before_retry', idempotencySupported: false, idempotencyKey: null,
        reconciliationSupported: true, verificationSupported: true, approvalRequirement: 'policy',
        approvalState: 'pending', sensitiveFields: ['content'], redactionRules: ['digest_arguments'], trusted: true,
      },
    });
    const approval = actions.request({
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-1',
      effectId: prepared.effectId,
      toolName: 'file_write',
      riskTier: 'caution',
      riskReasons: ['filesystem write'],
      normalized,
      expiresAt: Date.now() + 60_000,
    });
    expect(approval.effectId).toBe('side_effect:tool-call-1');
    expect(actions.listPending(admission.jobId)).toHaveLength(1);
    expect(actions.decide({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
      decision: 'approved',
      decidedBy: 'user',
      decisionChannel: 'tui',
    }).state).toBe('approved');
    expect(actions.authorizeExecution({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-1',
      effectId: approval.effectId,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
    }).authorized).toBe(true);
    expect(actions.authorizeExecution({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-1',
      effectId: approval.effectId,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
    })).toMatchObject({ authorized: false, duplicate: true });
  });

  it('replays approval lifecycle from reference-only Job events', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write',
      args: { path: 'event-result.txt', content: 'private approval content' },
      cwd: 'C:/workspace',
      mutates: true,
      riskTier: 'caution',
      policy,
    });
    const approval = actions.request({
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-events',
      toolName: 'file_write',
      riskTier: 'caution',
      riskReasons: ['filesystem write'],
      normalized,
    });
    actions.markDisplayed(approval.approvalId);
    actions.decide({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
      decision: 'approved',
      decidedBy: 'user',
      decisionChannel: 'tui',
    });
    actions.authorizeExecution({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-events',
      effectId: approval.effectId,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
    });

    const events = jobs.listEvents(admission.jobId).filter((event) => event.type.startsWith('approval.'));
    expect(events.map((event) => event.type)).toEqual([
      'approval.created', 'approval.displayed', 'approval.approved', 'approval.executed',
    ]);
    expect(events.every((event) => event.payload?.approvalId === approval.approvalId)).toBe(true);
    expect(JSON.stringify(events)).not.toContain('private approval content');
    expect(JSON.stringify(events)).not.toContain('normalized_execution_plan');
  });

  it.each([
    ['command', { command: 'echo changed' }],
    ['path', { path: 'other.txt' }],
    ['cwd', { cwd: 'C:/other' }],
    ['environment', { env: { MODE: 'changed' } }],
    ['network target', { url: 'https://other.test/' }],
  ])('rejects a changed %s after approval', (_label, changedArgs) => {
    const original = normalizeExecutionPlan({
      toolName: 'shell_exec',
      args: { command: 'echo one', path: 'result.txt', env: { MODE: 'safe' }, url: 'https://example.test/' },
      cwd: 'C:/workspace',
      mutates: true,
      riskTier: 'dangerous',
      policy,
    });
    const approval = actions.request({
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-change',
      toolName: 'shell_exec',
      riskTier: 'dangerous',
      riskReasons: [],
      normalized: original,
    });
    actions.decide({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      actionDigest: original.actionDigest,
      policySnapshotId: approval.policySnapshotId,
      decision: 'approved',
      decidedBy: 'user',
      decisionChannel: 'tui',
    });
    const changed = normalizeExecutionPlan({
      toolName: 'shell_exec',
      args: { command: 'echo one', path: 'result.txt', env: { MODE: 'safe' }, url: 'https://example.test/', ...changedArgs },
      cwd: typeof changedArgs.cwd === 'string' ? changedArgs.cwd : 'C:/workspace',
      mutates: true,
      riskTier: 'dangerous',
      policy,
    });
    expect(actions.authorizeExecution({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-change',
      effectId: approval.effectId,
      actionDigest: changed.actionDigest,
      policySnapshotId: changed.policySnapshot.policySnapshotId,
    })).toMatchObject({ authorized: false, reason: expect.stringMatching(/changed|mismatch|invalid/i) });
  });

  it('does not interpret normal text as an approval and rejects stale or terminal decisions', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write',
      args: { path: 'result.txt', content: 'ok' },
      cwd: 'C:/workspace',
      mutates: true,
      riskTier: 'caution',
      policy,
    });
    const approval = actions.request({
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId: 'tool-call-2',
      toolName: 'file_write',
      riskTier: 'caution',
      riskReasons: [],
      normalized,
    });
    expect(() => actions.decideFromInput({ approvalId: approval.approvalId, inputKind: 'message', content: 'yes' }))
      .toThrow(/explicit approval decision/i);
    expect(() => actions.decide({
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 2,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
      decision: 'approved',
      decidedBy: 'user',
      decisionChannel: 'tui',
    })).toThrow(/stale generation/i);
  });

  it('rejects an approved action when the execution fence is stale', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'stale.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const approval = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-call-stale-fence', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    actions.decide({
      approvalId: approval.approvalId, jobId: admission.jobId,
      attemptId: admission.attemptId, generation: 1,
      actionDigest: normalized.actionDigest, policySnapshotId: approval.policySnapshotId,
      decision: 'approved', decidedBy: 'user', decisionChannel: 'tui',
    });

    expect(actions.authorizeExecution({
      approvalId: approval.approvalId, jobId: admission.jobId,
      attemptId: admission.attemptId, generation: 1, fenceToken: 'stale-fence',
      toolCallId: 'tool-call-stale-fence', effectId: approval.effectId, actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
    })).toMatchObject({ authorized: false, reason: expect.stringMatching(/fence/i) });
    expect(actions.get(approval.approvalId)?.state).toBe('invalidated');
  });

  it('rejects changed Effect identity and a replacement fence after approval', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'bound.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const approve = (toolCallId: string) => {
      const prepared = jobs.prepareToolCall({
        toolCallId, jobId: admission.jobId, attemptId: admission.attemptId,
        generation: 1, fenceToken, toolName: 'file_write', normalizedArgsDigest: normalized.actionDigest,
        riskTier: 'caution', mutates: true, producer: 'test',
        effect: {
          classification: 'reconcilable_mutation', kind: 'filesystem.write', target: 'bound.txt',
          retrySafety: 'reconcile_before_retry', idempotencySupported: false, idempotencyKey: null,
          reconciliationSupported: true, verificationSupported: true, approvalRequirement: 'policy',
          approvalState: 'pending', sensitiveFields: [], redactionRules: [], trusted: true,
        },
      });
      const record = actions.request({
        jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
        toolCallId, effectId: prepared.effectId, toolName: 'file_write', riskTier: 'caution',
        riskReasons: [], normalized,
      });
      actions.decide({
        approvalId: record.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
        generation: 1, actionDigest: normalized.actionDigest, policySnapshotId: record.policySnapshotId,
        decision: 'approved', decidedBy: 'user', decisionChannel: 'tui',
      });
      return record;
    };

    const changedEffect = approve('tool-effect-binding');
    expect(actions.authorizeExecution({
      approvalId: changedEffect.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken, toolCallId: changedEffect.toolCallId, effectId: null,
      actionDigest: normalized.actionDigest, policySnapshotId: changedEffect.policySnapshotId,
    })).toMatchObject({ authorized: false, reason: expect.stringMatching(/binding|changed/i) });

    const changedFence = approve('tool-fence-binding');
    const replacementFence = 'replacement-fence';
    db.prepare('UPDATE runs SET fence_token = ?, lease_expires_at = ? WHERE attempt_id = ?')
      .run(replacementFence, Date.now() + 60_000, admission.attemptId);
    expect(actions.authorizeExecution({
      approvalId: changedFence.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken: replacementFence, toolCallId: changedFence.toolCallId,
      effectId: changedFence.effectId, actionDigest: normalized.actionDigest,
      policySnapshotId: changedFence.policySnapshotId,
    })).toMatchObject({ authorized: false, reason: expect.stringMatching(/binding|changed/i) });
  });

  it('restores pending approvals by exact ID after authority restart', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'restart.txt', content: 'ok' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const created = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-restart', toolName: 'file_write', riskTier: 'caution',
      riskReasons: ['filesystem write'], normalized, expiresAt: 10_000, now: 1_000,
    });
    actions.markDisplayed(created.approvalId, 2_000);

    const restarted = createActionAuthority({ db, jobEngine: jobs });
    expect(restarted.listPending(admission.jobId)).toEqual([
      expect.objectContaining({
        approvalId: created.approvalId,
        actionDigest: normalized.actionDigest,
        state: 'displayed',
        expiresAt: 10_000,
      }),
    ]);
  });

  it('rebinds one exact pending approval to the authoritative reclaimed fence', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'restart.txt', content: 'same' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const prepared = jobs.prepareToolCall({
      toolCallId: 'tool-reclaimed-approval', jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken, toolName: 'file_write', normalizedArgsDigest: 'same-digest',
      riskTier: 'caution', mutates: true, producer: 'test',
      effect: {
        classification: 'reconcilable_mutation', kind: 'filesystem.write', target: 'restart.txt',
        retrySafety: 'reconcile_before_retry', idempotencySupported: false, idempotencyKey: null,
        reconciliationSupported: true, verificationSupported: true, approvalRequirement: 'policy',
        approvalState: 'pending', sensitiveFields: ['content'], redactionRules: [], trusted: true,
      },
    });
    const original = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-reclaimed-approval', effectId: prepared.effectId,
      toolName: 'file_write', riskTier: 'caution', riskReasons: [], normalized,
    });
    actions.markDisplayed(original.approvalId);
    expect(jobs.detachAttemptForHost({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1,
      fenceToken, ownerId: 'test', reason: 'host restart',
      producer: 'test', eventIdempotencyKey: 'detach-for-approval-reclaim',
    }).applied).toBe(true);
    const reclaimed = jobs.claimAttempt({
      attemptId: admission.attemptId, ownerId: 'replacement-host', ttlMs: 60_000,
    });
    expect(reclaimed.acquired).toBe(true);
    expect(reclaimed.fenceToken).not.toBe(fenceToken);

    const rebound = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1,
      fenceToken: reclaimed.fenceToken!, toolCallId: 'tool-reclaimed-approval',
      effectId: prepared.effectId, toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });

    expect(rebound).toMatchObject({ approvalId: original.approvalId, state: 'displayed' });
    actions.decide({
      approvalId: rebound.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, actionDigest: normalized.actionDigest,
      policySnapshotId: rebound.policySnapshotId, decision: 'approved',
      decidedBy: 'user', decisionChannel: 'workbench',
    });
    expect(actions.authorizeExecution({
      approvalId: rebound.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken: reclaimed.fenceToken!, toolCallId: rebound.toolCallId,
      effectId: rebound.effectId, actionDigest: rebound.actionDigest,
      policySnapshotId: rebound.policySnapshotId,
    })).toMatchObject({ authorized: true });
    expect(db.prepare('SELECT COUNT(*) AS count FROM approvals WHERE job_id = ?')
      .get(admission.jobId)).toEqual({ count: 1 });
  });

  it('wakes the exact durable waiter after a browser denial and cleans up an aborted waiter', async () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'browser-denied.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const approval = actions.request({
      ...admission, generation: 1, fenceToken,
      toolCallId: 'tool-browser-denied', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    const waiting = actions.waitForDecision(approval.approvalId, { pollMs: 20 });
    actions.decide({
      approvalId: approval.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, actionDigest: approval.actionDigest, policySnapshotId: approval.policySnapshotId,
      decision: 'denied', decidedBy: 'user', decisionChannel: 'workbench',
    });
    await expect(waiting).resolves.toMatchObject({ state: 'denied', decision: 'denied' });

    const second = actions.request({
      ...admission, generation: 1, fenceToken,
      toolCallId: 'tool-aborted-wait', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    const controller = new AbortController();
    const aborted = actions.waitForDecision(second.approvalId, { signal: controller.signal, pollMs: 20 });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(actions.get(second.approvalId)?.state).toBe('created');
  });

  it('durably cancels every pending approval when its Job cancellation begins', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'cancelled.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const first = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-cancel-first', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    const second = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-cancel-second', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    actions.markDisplayed(second.approvalId, 2_000);

    expect(actions.cancelPendingForJob(admission.jobId, 'operator cancelled', 3_000))
      .toMatchObject({ changed: 2, approvals: [
        { approvalId: first.approvalId, state: 'cancelled', decision: 'cancelled' },
        { approvalId: second.approvalId, state: 'cancelled', decision: 'cancelled' },
      ] });
    expect(actions.listPending(admission.jobId)).toEqual([]);
    expect(actions.cancelPendingForJob(admission.jobId, 'operator cancelled', 4_000))
      .toMatchObject({ changed: 0, approvals: [] });
  });

  it('rejects approval decisions after the Job enters cancelling', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'too-late.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const approval = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-too-late', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    const job = jobs.getJob(admission.jobId)!;
    expect(jobs.transitionJob({
      jobId: admission.jobId, attemptId: admission.attemptId,
      expectedStateVersion: job.stateVersion, generation: 1, fenceToken,
      to: 'cancelling', eventIdempotencyKey: 'approval-job-cancelling', producer: 'test',
    }).applied).toBe(true);

    expect(() => actions.decide({
      approvalId: approval.approvalId, jobId: admission.jobId,
      attemptId: admission.attemptId, generation: 1,
      actionDigest: normalized.actionDigest, policySnapshotId: approval.policySnapshotId,
      decision: 'approved', decidedBy: 'user', decisionChannel: 'workbench',
    })).toThrow(/active Job/i);
    expect(actions.get(approval.approvalId)?.state).toBe('created');
  });

  it('preserves denial and exact approved identity across authority restart', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'restart-decision.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const request = (toolCallId: string) => actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId, toolName: 'file_write', riskTier: 'caution', riskReasons: [], normalized,
    });
    const denied = request('tool-restart-denied');
    actions.decide({
      approvalId: denied.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, actionDigest: normalized.actionDigest, policySnapshotId: denied.policySnapshotId,
      decision: 'denied', decidedBy: 'user', decisionChannel: 'tui',
    });
    const approved = request('tool-restart-approved');
    actions.decide({
      approvalId: approved.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, actionDigest: normalized.actionDigest, policySnapshotId: approved.policySnapshotId,
      decision: 'approved', decidedBy: 'user', decisionChannel: 'tui',
    });

    const restarted = createActionAuthority({ db, jobEngine: createJobEngine({ db }) });
    expect(restarted.get(denied.approvalId)?.state).toBe('denied');
    expect(restarted.authorizeExecution({
      approvalId: denied.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken, toolCallId: denied.toolCallId, effectId: denied.effectId,
      actionDigest: normalized.actionDigest, policySnapshotId: denied.policySnapshotId,
    })).toMatchObject({ authorized: false, reason: 'approval is denied' });
    expect(restarted.authorizeExecution({
      approvalId: approved.approvalId, jobId: admission.jobId, attemptId: admission.attemptId,
      generation: 1, fenceToken, toolCallId: approved.toolCallId, effectId: approved.effectId,
      actionDigest: normalized.actionDigest, policySnapshotId: approved.policySnapshotId,
    }).authorized).toBe(true);
  });

  it('makes duplicate decisions idempotent but rejects a conflicting decision', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'once.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const approval = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-decision', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    const decision = {
      approvalId: approval.approvalId,
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      actionDigest: normalized.actionDigest,
      policySnapshotId: approval.policySnapshotId,
      decision: 'approved' as const,
      decisionScope: 'session' as const,
      decidedBy: 'user',
      decisionChannel: 'tui',
    };
    expect(actions.decide(decision).state).toBe('approved');
    expect(actions.get(approval.approvalId)?.decisionScope).toBe('session');
    expect(actions.decide(decision).state).toBe('approved');
    expect(() => actions.decide({ ...decision, decision: 'denied' })).toThrow(/conflicting decision/i);
  });

  it('expires approvals and rejects decisions after the Job becomes terminal', () => {
    const normalized = normalizeExecutionPlan({
      toolName: 'file_write', args: { path: 'late.txt' }, cwd: 'C:/workspace',
      mutates: true, riskTier: 'caution', policy,
    });
    const expired = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-expired', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized, expiresAt: 2, now: 1,
    });
    expect(() => actions.decide({
      approvalId: expired.approvalId, jobId: admission.jobId,
      attemptId: admission.attemptId, generation: 1,
      actionDigest: normalized.actionDigest, policySnapshotId: expired.policySnapshotId,
      decision: 'approved', decidedBy: 'user', decisionChannel: 'tui', now: 3,
    })).toThrow(/expired/i);
    expect(actions.get(expired.approvalId)?.state).toBe('expired');

    const pending = actions.request({
      jobId: admission.jobId, attemptId: admission.attemptId, generation: 1, fenceToken,
      toolCallId: 'tool-terminal', toolName: 'file_write', riskTier: 'caution',
      riskReasons: [], normalized,
    });
    jobs.cancelJob({ jobId: admission.jobId, producer: 'test', reason: 'stop', eventIdempotencyKey: 'stop' });
    expect(() => actions.decide({
      approvalId: pending.approvalId, jobId: admission.jobId,
      attemptId: admission.attemptId, generation: 1,
      actionDigest: normalized.actionDigest, policySnapshotId: pending.policySnapshotId,
      decision: 'approved', decidedBy: 'user', decisionChannel: 'tui',
    })).toThrow(/terminal Job/i);
  });

  it('keeps multiple approvals independent and never persists raw secret values', () => {
    const make = (toolCallId: string, filePath: string) => actions.request({
      jobId: admission.jobId,
      attemptId: admission.attemptId,
      generation: 1,
      fenceToken,
      toolCallId,
      toolName: 'file_write',
      riskTier: 'caution',
      riskReasons: [],
      normalized: normalizeExecutionPlan({
        toolName: 'file_write',
        args: { path: filePath, apiKey: 'private-fixture-value' },
        cwd: 'C:/workspace',
        mutates: true,
        riskTier: 'caution',
        policy: { ...policy, jobOverrides: { accessToken: 'private-fixture-value' } },
      }),
    });
    const first = make('tool-one', 'one.txt');
    const second = make('tool-two', 'two.txt');
    expect(actions.listPending(admission.jobId).map((entry) => entry.approvalId)).toEqual([
      first.approvalId,
      second.approvalId,
    ]);
    const persisted = db.prepare(
      'SELECT normalized_execution_plan AS plan FROM approvals ORDER BY request_sequence',
    ).all() as Array<{ plan: string }>;
    const policies = db.prepare('SELECT job_overrides_json AS value FROM policy_snapshots').all() as Array<{ value: string }>;
    expect(JSON.stringify({ persisted, policies })).not.toContain('private-fixture-value');
  });
});
