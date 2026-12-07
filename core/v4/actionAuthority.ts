/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Db } from './daemon/db/connection';
import type { JobEngine } from './daemon/jobEngine';
import type { LocalAccessBinding } from './localNetworkContext';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentJobExecutionContext, currentPreparedDurableToolCall } from './daemon/jobExecutionContext';

const storage = new AsyncLocalStorage<{
  binding: Readonly<LocalAccessBinding>;
  check: (binding: LocalAccessBinding, url: string, capability: string, principalDigest: string | null) => void;
  active: boolean;
}>();

async function runWithLocalNetworkContext<T>(
  binding: LocalAccessBinding,
  check: (binding: LocalAccessBinding, url: string, capability: string, principalDigest: string | null) => void,
  operation: () => T | Promise<T>,
): Promise<T> {
  const context = { binding: Object.freeze({ ...binding }), check, active: true };
  try { return await storage.run(context, operation); }
  finally { context.active = false; }
}

export function assertLocalNetworkAccess(url: string, capability: string, principalDigest: string | null = null): void {
  const context = storage.getStore();
  if (!context?.active) throw new Error('Local network access requires a live durable approval');
  const current = currentJobExecutionContext();
  const binding = context.binding;
  if (current && (current.jobId !== binding.jobId || current.attemptId !== binding.attemptId
    || current.generation !== binding.generation || current.fenceToken !== binding.fenceToken)) {
    throw new Error('Local network approval belongs to another Job or Attempt');
  }
  const toolCall = currentPreparedDurableToolCall();
  if (toolCall && toolCall.toolCallId !== binding.toolCallId) {
    throw new Error('Local network approval belongs to another ToolCall');
  }
  context.check(binding, url, capability, principalDigest);
}



export interface PolicySnapshotInput {
  trustLevel: string;
  autonomyPolicy: string;
  approvalMode: string;
  toolMetadataVersion: string;
  sandboxPolicy: unknown;
  networkPolicy: unknown;
  pluginGrants: unknown;
  mcpGrants: unknown;
  spendingLimits?: unknown;
  workspaceOverrides: unknown;
  jobOverrides: unknown;
}

export interface PolicySnapshot extends PolicySnapshotInput {
  policySnapshotId: string;
  schemaVersion: 1;
  digest: string;
}

export interface NormalizedExecutionPlan {
  toolName: string;
  args: Readonly<Record<string, unknown>>;
  cwd: string;
  executable: string | null;
  shell: string | null;
  environmentFingerprint: string | null;
  networkTargets: readonly string[];
  affectedResources: readonly string[];
  mutates: boolean;
  riskTier: string;
}

export interface NormalizedAction {
  plan: Readonly<NormalizedExecutionPlan>;
  actionDigest: string;
  policySnapshot: PolicySnapshot;
}

export type ApprovalScope = 'once' | 'session' | 'permanent';

export interface ApprovalRecord {
  approvalId: string;
  jobId: string;
  attemptId: string;
  generation: number;
  toolCallId: string;
  effectId: string | null;
  requestSequence: number;
  toolName: string;
  riskTier: string;
  actionDigest: string;
  policySnapshotId: string;
  fenceDigest: string | null;
  state: 'created' | 'displayed' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'invalidated' | 'executed' | 'stale_rejected';
  decision: string | null;
  decisionScope: ApprovalScope | null;
  requestedAt: number;
  displayedAt: number | null;
  decidedAt: number | null;
  expiresAt: number | null;
  executedAt: number | null;
  invalidationReason: string | null;
}

export interface ActionAuthority {
  /** Use an explicitly approved network scope for this operation only. */
  runWithLocalAccess<T>(binding: LocalAccessBinding, operation: () => T | Promise<T>): Promise<T>;
  request(command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    toolCallId: string;
    effectId?: string | null;
    toolName: string;
    riskTier: string;
    riskReasons: string[];
    normalized: NormalizedAction;
    expiresAt?: number | null;
    now?: number;
  }): ApprovalRecord;
  get(approvalId: string): ApprovalRecord | null;
  listPending(jobId: string): ApprovalRecord[];
  waitForDecision(approvalId: string, options?: { signal?: AbortSignal; pollMs?: number }): Promise<ApprovalRecord>;
  cancelPendingForJob(jobId: string, reason: string, now?: number): {
    changed: number;
    approvals: ApprovalRecord[];
  };
  markDisplayed(approvalId: string, now?: number): ApprovalRecord;
  decide(command: {
    approvalId: string;
    jobId: string;
    attemptId: string;
    generation: number;
    actionDigest: string;
    policySnapshotId: string;
    decision: 'approved' | 'denied' | 'cancelled';
    decisionInputId?: string | null;
    decisionScope?: ApprovalScope | null;
    decidedBy: string;
    decisionChannel: string;
    now?: number;
  }): ApprovalRecord;
  decideFromInput(command: { approvalId: string; inputKind: string; content: string }): never;
  authorizeExecution(command: {
    approvalId: string;
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    toolCallId: string;
    effectId: string | null;
    actionDigest: string;
    policySnapshotId: string;
    now?: number;
  }): { authorized: boolean; duplicate?: boolean; reason?: string };
  invalidate(approvalId: string, reason: string, now?: number): ApprovalRecord;
}

interface ApprovalRow {
  approval_id: string;
  job_id: string;
  attempt_id: string;
  generation: number;
  tool_call_id: string;
  effect_id: string | null;
  request_sequence: number;
  tool_name: string;
  risk_tier: string;
  action_digest: string;
  policy_snapshot_id: string;
  fence_token_digest: string | null;
  state: ApprovalRecord['state'];
  decision: string | null;
  decision_scope: ApprovalScope | null;
  requested_at: number;
  displayed_at: number | null;
  decided_at: number | null;
  expires_at: number | null;
  executed_at: number | null;
  invalidation_reason: string | null;
}

const SENSITIVE_KEY = /(?:api[_-]?key|token|secret|password|authorization|cookie|credential)/i;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
  }
  return value;
}

function redactedCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactedCanonical);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [
      key,
      SENSITIVE_KEY.test(key) ? '[redacted]' : redactedCanonical(source[key]),
    ]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

function sha(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex');
}

function makeId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function policySnapshot(input: PolicySnapshotInput): PolicySnapshot {
  const safe = redactedCanonical(input) as PolicySnapshotInput;
  const digest = sha({ schemaVersion: 1, ...safe });
  return deepFreeze({
    ...safe,
    schemaVersion: 1 as const,
    digest,
    policySnapshotId: `policy_${digest}`,
  });
}

function firstCommandToken(command: string): string | null {
  const match = command.trim().match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

function canonicalPath(value: string): string {
  const suffix: string[] = [];
  let cursor = path.resolve(value);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return path.resolve(value);
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  let resolved: string;
  try { resolved = fs.realpathSync.native(cursor); }
  catch { resolved = cursor; }
  return path.join(resolved, ...suffix);
}

function resolveResource(value: unknown, cwd: string): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return canonicalPath(path.resolve(cwd, value));
}

export function normalizeExecutionPlan(command: {
  toolName: string;
  args: Record<string, unknown>;
  cwd: string;
  mutates: boolean;
  riskTier: string;
  policy: PolicySnapshotInput;
}): NormalizedAction {
  const requestedCwd = typeof command.args.cwd === 'string' ? command.args.cwd : command.cwd;
  const cwd = canonicalPath(path.resolve(command.cwd, requestedCwd));
  const rawCommand = typeof command.args.command === 'string' ? command.args.command : null;
  const structuredRuntime = command.toolName === 'process_spawn' && command.args.runtime === 'node';
  const requestedExecutable = typeof command.args.executable === 'string' ? command.args.executable.trim() : '';
  const executable = rawCommand
    ? firstCommandToken(rawCommand)
    : structuredRuntime
      ? canonicalPath(path.resolve(requestedExecutable && !/^(?:node|node\.exe)$/iu.test(requestedExecutable)
        ? requestedExecutable
        : process.execPath))
      : null;
  const shell = rawCommand ? (process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh') : null;
  const env = command.args.env && typeof command.args.env === 'object' && !Array.isArray(command.args.env)
    ? command.args.env as Record<string, unknown>
    : null;
  const structuredScript = structuredRuntime && typeof command.args.script === 'string'
    ? canonicalPath(path.resolve(cwd, command.args.script))
    : null;
  const executableIdentity = executable ? (() => {
    try {
      const stat = fs.statSync(executable);
      return { path: executable, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
    } catch { return { path: executable, unavailable: true }; }
  })() : null;
  const scriptIdentity = structuredScript ? (() => {
    try {
      const contents = fs.readFileSync(structuredScript);
      return { path: structuredScript, size: contents.byteLength, sha256: createHash('sha256').update(contents).digest('hex') };
    } catch { return { path: structuredScript, unavailable: true }; }
  })() : null;
  const environmentFingerprint = env || executableIdentity || scriptIdentity
    ? sha({ env, executableIdentity, scriptIdentity })
    : null;
  const networkTargets = ['url', 'endpoint', 'host'].map((key) => command.args[key])
    .filter((value): value is string => typeof value === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(value))
    .sort();
  const affectedResources = ['path', 'file', 'from', 'to', 'source', 'destination', 'script', 'cwd']
    .map((key) => resolveResource(command.args[key], cwd))
    .filter((value): value is string => value !== null)
    .sort();
  const safeArgs = redactedCanonical(command.args) as Record<string, unknown>;
  const plan: NormalizedExecutionPlan = deepFreeze({
    toolName: command.toolName,
    args: safeArgs,
    cwd,
    executable,
    shell,
    environmentFingerprint,
    networkTargets,
    affectedResources,
    mutates: command.mutates,
    riskTier: command.riskTier,
  });
  const snapshot = policySnapshot(command.policy);
  const actionDigest = sha({
    toolName: command.toolName,
    args: canonical(command.args),
    cwd,
    executable,
    shell,
    environmentFingerprint,
    networkTargets,
    affectedResources,
    mutates: command.mutates,
    riskTier: command.riskTier,
    policyDigest: snapshot.digest,
  });
  return deepFreeze({ plan, actionDigest, policySnapshot: snapshot });
}

function mapApproval(row: ApprovalRow): ApprovalRecord {
  return {
    approvalId: row.approval_id,
    jobId: row.job_id,
    attemptId: row.attempt_id,
    generation: row.generation,
    toolCallId: row.tool_call_id,
    effectId: row.effect_id,
    requestSequence: row.request_sequence,
    toolName: row.tool_name,
    riskTier: row.risk_tier,
    actionDigest: row.action_digest,
    policySnapshotId: row.policy_snapshot_id,
    fenceDigest: row.fence_token_digest,
    state: row.state,
    decision: row.decision,
    decisionScope: row.decision_scope,
    requestedAt: row.requested_at,
    displayedAt: row.displayed_at,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
    executedAt: row.executed_at,
    invalidationReason: row.invalidation_reason,
  };
}

export function createActionAuthority(options: { db: Db; jobEngine: JobEngine }): ActionAuthority {
  const { db, jobEngine } = options;
  const get = (approvalId: string): ApprovalRecord | null => {
    const row = db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId) as ApprovalRow | undefined;
    return row ? mapApproval(row) : null;
  };
  const persistPolicy = (snapshot: PolicySnapshot, now: number): void => {
    const p = snapshot;
    db.prepare(
      `INSERT OR IGNORE INTO policy_snapshots (
         policy_snapshot_id, schema_version, digest, trust_level, autonomy_policy,
         approval_mode, tool_metadata_version, sandbox_policy_json,
         network_policy_json, plugin_grants_json, mcp_grants_json,
         spending_limits_json, workspace_overrides_json, job_overrides_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.policySnapshotId,
      p.schemaVersion,
      p.digest,
      p.trustLevel,
      p.autonomyPolicy,
      p.approvalMode,
      p.toolMetadataVersion,
      stableJson(p.sandboxPolicy),
      stableJson(p.networkPolicy),
      stableJson(p.pluginGrants),
      stableJson(p.mcpGrants),
      p.spendingLimits === undefined ? null : stableJson(p.spendingLimits),
      stableJson(p.workspaceOverrides),
      stableJson(p.jobOverrides),
      now,
    );
  };
  const appendApprovalEvent = (
    record: ApprovalRecord,
    type: string,
    producer: string,
    idempotencySuffix?: string,
  ): void => {
    const result = jobEngine.appendJobEvent({
      jobId: record.jobId,
      attemptId: record.attemptId,
      generation: record.generation,
      type,
      producer,
      idempotencyKey: `approval:${record.approvalId}:${type}${idempotencySuffix ? `:${idempotencySuffix}` : ''}`,
      payload: {
        approvalId: record.approvalId,
        toolCallId: record.toolCallId,
        effectId: record.effectId,
        actionDigest: record.actionDigest,
        policySnapshotId: record.policySnapshotId,
        fenceDigest: record.fenceDigest,
        state: record.state,
      },
    });
    if (!result.applied && !result.duplicate) {
      throw new Error(`Approval event rejected: ${result.conflict ?? 'unknown conflict'}`);
    }
  };

  return {
    runWithLocalAccess(binding, operation) {
      return runWithLocalNetworkContext(binding, (bound, rawUrl, capability, principalDigest) => {
        // Re-read durable state at every dispatch. Neither the caller's copy of
        // an Approval nor a connected transport is a source of permission.
        const record = get(bound.approvalId);
        const job = jobEngine.getJob(bound.jobId);
        const attempt = jobEngine.getAttempt(bound.attemptId);
        const now = Date.now();
        if (!record || !job || !attempt || !['approved', 'executed'].includes(record.state)
          || record.decision !== 'approved' || record.expiresAt === null || record.expiresAt <= now
          || record.jobId !== bound.jobId || record.attemptId !== bound.attemptId
          || record.generation !== bound.generation || record.fenceDigest !== sha(bound.fenceToken)
          || record.toolCallId !== bound.toolCallId || record.effectId !== bound.effectId
          || record.actionDigest !== bound.actionDigest || record.policySnapshotId !== bound.policySnapshotId
          || record.toolName !== bound.action || job.workspaceId !== bound.workspaceId
          || !bound.workspaceId || job.sessionId !== bound.sessionId
          || job.activeAttemptId !== bound.attemptId || attempt.jobId !== bound.jobId
          || attempt.generation !== bound.generation || attempt.fenceToken !== bound.fenceToken
          || attempt.leaseExpiresAt === null || attempt.leaseExpiresAt <= now
          || !['running', 'waiting'].includes(job.status)
          || !['running', 'waiting', 'leased'].includes(attempt.status)) {
          throw new Error('Local network approval is missing, revoked, expired, or bound to another action');
        }
        const policy = db.prepare('SELECT network_policy_json FROM policy_snapshots WHERE policy_snapshot_id = ?')
          .get(record.policySnapshotId) as { network_policy_json: string } | undefined;
        const scope = policy ? JSON.parse(policy.network_policy_json).localAccess : null;
        const target = new URL(rawUrl);
        if (!scope || target.username || target.password || !['http:', 'https:'].includes(target.protocol)
          || scope.origin !== target.origin || scope.action !== bound.action
          || scope.workspaceId !== bound.workspaceId || scope.sessionId !== bound.sessionId
          || scope.accountId !== bound.accountId || (scope.principalDigest ?? null) !== principalDigest
          || !Number.isSafeInteger(scope.expiresAt)
          || scope.expiresAt <= now || !Array.isArray(scope.capabilities)
          || !scope.capabilities.includes(capability)) {
          throw new Error('Local network approval scope does not match dispatch');
        }
        if (record.effectId) {
          const effect = db.prepare(`SELECT se.key FROM side_effect_ledger se
            JOIN tool_calls tc ON tc.tool_call_id = se.tool_call_id
            WHERE se.key=? AND se.job_id=? AND se.attempt_id=? AND se.generation=?
              AND tc.tool_call_id=? AND tc.side_effect_id=se.key`)
            .get(record.effectId, bound.jobId, bound.attemptId, bound.generation, bound.toolCallId);
          if (!effect) throw new Error('Local network approval Effect binding changed');
        }
        if (bound.accountId !== null) {
          const account = db.prepare(`SELECT a.account_id FROM connected_accounts a
            JOIN integration_job_account_bindings b ON b.account_id=a.account_id
            WHERE a.account_id=? AND a.workspace_id=? AND a.status='active'
              AND a.health='healthy' AND a.revoked_at IS NULL
              AND b.job_id=? AND b.workspace_id=a.workspace_id AND b.owner_id=a.owner_id
              AND b.bound_attempt_id=? AND b.bound_generation=?`)
            .get(bound.accountId, bound.workspaceId, bound.jobId, bound.attemptId, bound.generation);
          if (!account) throw new Error('Local network account authority is stale or revoked');
        }
      }, operation);
    },
    request(command) {
      const now = command.now ?? Date.now();
      const job = jobEngine.getJob(command.jobId);
      const attempt = jobEngine.getAttempt(command.attemptId);
      if (
        !job || !attempt || job.activeAttemptId !== command.attemptId ||
        attempt.jobId !== command.jobId || attempt.generation !== command.generation ||
        attempt.fenceToken !== command.fenceToken || attempt.leaseExpiresAt === null || attempt.leaseExpiresAt <= now ||
        ['cancelling', 'cancelled', 'completed', 'failed', 'dead_letter', 'completed_unverified', 'verification_failed', 'abandoned'].includes(job.status)
      ) {
        throw new Error('Approval target has a stale generation or fence');
      }
      if (command.effectId) {
        const effect = db.prepare(
          `SELECT se.key
             FROM side_effect_ledger se
             JOIN tool_calls tc ON tc.tool_call_id = se.tool_call_id
            WHERE se.key = ? AND se.job_id = ? AND se.attempt_id = ?
              AND se.generation = ? AND tc.tool_call_id = ?`,
        ).get(
          command.effectId,
          command.jobId,
          command.attemptId,
          command.generation,
          command.toolCallId,
        ) as { key: string } | undefined;
        if (!effect) throw new Error('Approval Effect binding mismatch or stale generation');
      }
      const transaction = db.transaction(() => {
        persistPolicy(command.normalized.policySnapshot, now);
        const existing = db.prepare(
          `SELECT * FROM approvals
            WHERE job_id = ? AND attempt_id = ? AND generation = ? AND tool_call_id = ?
            ORDER BY request_sequence DESC LIMIT 1`,
        ).get(
          command.jobId,
          command.attemptId,
          command.generation,
          command.toolCallId,
        ) as ApprovalRow | undefined;
        if (existing) {
          let record = mapApproval(existing);
          const requestedFenceDigest = sha(command.fenceToken);
          if (
            record.effectId !== (command.effectId ?? null)
            || record.toolName !== command.toolName
            || record.riskTier !== command.riskTier
            || record.actionDigest !== command.normalized.actionDigest
            || record.policySnapshotId !== command.normalized.policySnapshot.policySnapshotId
          ) throw new Error('Existing durable approval identity does not match the requested action');
          if (record.fenceDigest !== requestedFenceDigest) {
            if (!['created', 'displayed', 'approved'].includes(record.state)) {
              throw new Error('Existing durable approval identity does not match the requested action');
            }
            const changed = db.prepare(
              `UPDATE approvals SET fence_token_digest = ?
                WHERE approval_id = ? AND fence_token_digest = ?
                  AND state IN ('created','displayed','approved')`,
            ).run(requestedFenceDigest, record.approvalId, record.fenceDigest);
            if (changed.changes !== 1) throw new Error('Approval fence rebind lost its authority race');
            record = get(record.approvalId)!;
            appendApprovalEvent(record, 'approval.rebound', 'approval', requestedFenceDigest);
          }
          return record;
        }
        const sequence = (db.prepare(
          'SELECT COALESCE(MAX(request_sequence), 0) + 1 AS sequence FROM approvals WHERE job_id = ?',
        ).get(command.jobId) as { sequence: number }).sequence;
        const approvalId = makeId('approval');
        db.prepare(
          `INSERT INTO approvals (
             approval_id, job_id, attempt_id, generation, tool_call_id, effect_id,
             request_sequence, tool_name, risk_tier, risk_reasons_json,
             normalized_execution_plan, action_digest, policy_snapshot_id, fence_token_digest,
             state, requested_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?)`,
        ).run(
          approvalId,
          command.jobId,
          command.attemptId,
          command.generation,
          command.toolCallId,
          command.effectId ?? null,
          sequence,
          command.toolName,
          command.riskTier,
          stableJson(command.riskReasons),
          stableJson(command.normalized.plan),
          command.normalized.actionDigest,
          command.normalized.policySnapshot.policySnapshotId,
          sha(command.fenceToken),
          now,
          command.expiresAt ?? null,
        );
        const record = get(approvalId)!;
        appendApprovalEvent(record, 'approval.created', 'approval');
        return record;
      });
      return transaction.immediate();
    },
    get,
    listPending(jobId) {
      return (db.prepare(
        `SELECT * FROM approvals
          WHERE job_id = ? AND state IN ('created','displayed')
          ORDER BY request_sequence`,
      ).all(jobId) as ApprovalRow[]).map(mapApproval);
    },
    waitForDecision(approvalId, waitOptions = {}) {
      const pollMs = Math.max(20, Math.min(1_000, waitOptions.pollMs ?? 50));
      return new Promise<ApprovalRecord>((resolve, reject) => {
        let timer: NodeJS.Timeout | null = null;
        let settled = false;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          timer = null;
          waitOptions.signal?.removeEventListener('abort', onAbort);
        };
        const finish = (record: ApprovalRecord) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(record);
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const onAbort = () => {
          const error = new Error('Approval decision wait was interrupted');
          error.name = 'AbortError';
          fail(error);
        };
        const inspect = () => {
          if (waitOptions.signal?.aborted) { onAbort(); return; }
          const record = get(approvalId);
          if (!record) { fail(new Error('Approval not found')); return; }
          if (!['created', 'displayed'].includes(record.state)) { finish(record); return; }
          timer = setTimeout(inspect, pollMs);
        };
        waitOptions.signal?.addEventListener('abort', onAbort, { once: true });
        inspect();
      });
    },
    cancelPendingForJob(jobId, reason, now = Date.now()) {
      return db.transaction(() => {
        const pending = (db.prepare(
          `SELECT * FROM approvals
            WHERE job_id = ? AND state IN ('created','displayed','approved')
            ORDER BY request_sequence`,
        ).all(jobId) as ApprovalRow[]).map(mapApproval);
        const approvals: ApprovalRecord[] = [];
        for (const record of pending) {
          const changed = db.prepare(
            `UPDATE approvals
                SET state = 'cancelled', decision = 'cancelled', decided_at = ?,
                    invalidation_reason = ?
              WHERE approval_id = ? AND state IN ('created','displayed','approved')`,
          ).run(now, reason, record.approvalId);
          if (changed.changes !== 1) continue;
          const updated = get(record.approvalId)!;
          appendApprovalEvent(updated, 'approval.cancelled', 'approval');
          approvals.push(updated);
        }
        db.prepare(
          `UPDATE automation_approval_continuations
              SET state = 'cancelled',claim_owner = NULL,claim_token = NULL,claim_expires_at = NULL,
                  terminal_at = COALESCE(terminal_at,?),updated_at = ?
            WHERE job_id = ? AND state IN ('preparing','waiting_approval','claimed','approved','unknown')`,
        ).run(now, now, jobId);
        return { changed: approvals.length, approvals };
      }).immediate();
    },
    markDisplayed(approvalId, now = Date.now()) {
      return db.transaction(() => {
        db.prepare(
          `UPDATE approvals SET state = 'displayed', displayed_at = COALESCE(displayed_at, ?)
            WHERE approval_id = ? AND state = 'created'`,
        ).run(now, approvalId);
        const record = get(approvalId);
        if (!record) throw new Error('Approval not found');
        appendApprovalEvent(record, 'approval.displayed', 'approval');
        return record;
      }).immediate();
    },
    decide(command) {
      let expired = false;
      const result = db.transaction(() => {
        const record = get(command.approvalId);
        if (!record) throw new Error('Approval not found');
        const job = jobEngine.getJob(command.jobId);
        const attempt = jobEngine.getAttempt(command.attemptId);
        if (!job || ['cancelling', 'cancelled', 'completed', 'failed', 'dead_letter', 'completed_unverified', 'verification_failed', 'abandoned'].includes(job.status)) {
          throw new Error('Approval decisions require an active Job; a terminal Job or cancellation state rejects them');
        }
        if (
          !attempt || job.activeAttemptId !== command.attemptId ||
          attempt.jobId !== command.jobId || attempt.generation !== command.generation
        ) {
          throw new Error('Approval decision has a stale generation');
        }
        if (
          record.jobId !== command.jobId || record.attemptId !== command.attemptId ||
          record.generation !== command.generation
        ) throw new Error('Approval decision binding mismatch or stale generation');
        if (record.actionDigest !== command.actionDigest || record.policySnapshotId !== command.policySnapshotId) {
          this.invalidate(command.approvalId, 'action or policy changed', command.now);
          throw new Error('Approval action or policy changed');
        }
        if (record.state === 'approved' || record.state === 'denied' || record.state === 'cancelled') {
          if (record.decision !== command.decision) throw new Error('Approval received a conflicting decision');
          return record;
        }
        if (!['created', 'displayed'].includes(record.state)) throw new Error(`Approval is ${record.state}`);
        const now = command.now ?? Date.now();
        if (record.expiresAt !== null && record.expiresAt <= now) {
          db.prepare(
            `UPDATE approvals SET state = 'expired', decided_at = ? WHERE approval_id = ? AND state IN ('created','displayed')`,
          ).run(now, command.approvalId);
          expired = true;
          const updated = get(command.approvalId)!;
          appendApprovalEvent(updated, 'approval.expired', command.decidedBy);
          return updated;
        }
        db.prepare(
          `UPDATE approvals SET state = ?, decision = ?, decision_input_id = ?, decision_scope = ?,
              decided_by = ?, decision_channel = ?, decided_at = ?
            WHERE approval_id = ? AND state IN ('created','displayed')`,
        ).run(
          command.decision,
          command.decision,
          command.decisionInputId ?? null,
          command.decisionScope ?? 'once',
          command.decidedBy,
          command.decisionChannel,
          now,
          command.approvalId,
        );
        const updated = get(command.approvalId)!;
        appendApprovalEvent(updated, `approval.${command.decision}`, command.decidedBy);
        return updated;
      }).immediate();
      if (expired) throw new Error('Approval expired');
      return result;
    },
    decideFromInput() {
      throw new Error('An explicit approval decision command is required; normal text is never consent');
    },
    authorizeExecution(command) {
      return db.transaction(() => {
        const record = get(command.approvalId);
        if (!record) return { authorized: false, reason: 'approval not found' };
        if (record.state === 'executed') return { authorized: false, duplicate: true, reason: 'approval already executed' };
        if (record.state !== 'approved') return { authorized: false, reason: `approval is ${record.state}` };
        const job = jobEngine.getJob(command.jobId);
        const attempt = jobEngine.getAttempt(command.attemptId);
        const now = command.now ?? Date.now();
        if (
          !job || !attempt || job.activeAttemptId !== command.attemptId ||
          attempt.generation !== command.generation ||
          attempt.fenceToken !== command.fenceToken ||
          attempt.leaseExpiresAt === null || attempt.leaseExpiresAt <= now ||
          !['running', 'waiting'].includes(job.status) ||
          !['running', 'waiting', 'leased'].includes(attempt.status)
        ) {
          this.invalidate(command.approvalId, 'stale Job or Attempt generation', command.now);
          return { authorized: false, reason: 'stale Job, Attempt generation, or fence' };
        }
        if (
          record.jobId !== command.jobId || record.attemptId !== command.attemptId ||
          record.generation !== command.generation || record.toolCallId !== command.toolCallId ||
          record.effectId !== command.effectId || record.fenceDigest !== sha(command.fenceToken) ||
          record.actionDigest !== command.actionDigest || record.policySnapshotId !== command.policySnapshotId
        ) {
          this.invalidate(command.approvalId, 'approved action changed or binding mismatch', command.now);
          return { authorized: false, reason: 'approved action changed or binding mismatch' };
        }
        if (record.effectId) {
          const effect = db.prepare(
            `SELECT se.key
               FROM side_effect_ledger se
               JOIN tool_calls tc ON tc.tool_call_id = se.tool_call_id
              WHERE se.key = ? AND se.job_id = ? AND se.attempt_id = ?
                AND se.generation = ? AND tc.tool_call_id = ? AND tc.side_effect_id = se.key`,
          ).get(record.effectId, record.jobId, record.attemptId, record.generation, record.toolCallId);
          if (!effect) {
            this.invalidate(command.approvalId, 'approval Effect binding changed', command.now);
            return { authorized: false, reason: 'approval Effect binding changed' };
          }
        }
        if (record.expiresAt !== null && record.expiresAt <= now) {
          db.prepare(`UPDATE approvals SET state = 'expired', invalidated_at = ? WHERE approval_id = ? AND state = 'approved'`)
            .run(now, command.approvalId);
          appendApprovalEvent(get(command.approvalId)!, 'approval.expired', 'approval');
          return { authorized: false, reason: 'approval expired' };
        }
        const changed = db.prepare(
          `UPDATE approvals SET state = 'executed', executed_at = ? WHERE approval_id = ? AND state = 'approved'`,
        ).run(now, command.approvalId);
        if (changed.changes !== 1) {
          return { authorized: false, duplicate: true, reason: 'approval execution already claimed' };
        }
        appendApprovalEvent(get(command.approvalId)!, 'approval.executed', 'approval');
        return { authorized: true };
      }).immediate();
    },
    invalidate(approvalId, reason, now = Date.now()) {
      return db.transaction(() => {
        db.prepare(
          `UPDATE approvals
              SET state = 'invalidated', invalidated_at = ?, invalidation_reason = ?
            WHERE approval_id = ? AND (state IN ('created','displayed','approved')
              OR (state = 'executed' AND EXISTS (
                SELECT 1 FROM policy_snapshots p WHERE p.policy_snapshot_id = approvals.policy_snapshot_id
                  AND json_type(p.network_policy_json, '$.localAccess') = 'object'
              )))`,
        ).run(now, reason, approvalId);
        const record = get(approvalId);
        if (!record) throw new Error('Approval not found');
        appendApprovalEvent(record, 'approval.invalidated', 'approval');
        return record;
      }).immediate();
    },
  };
}
