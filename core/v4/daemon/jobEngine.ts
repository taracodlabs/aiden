/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { createHash, randomBytes } from 'node:crypto';

import type { Db } from './db/connection';
import type {
  EffectApprovalRequirement,
  EffectClassification,
  EffectRetrySafety,
  EffectReconciliationData,
} from '../effectContract';
import type {
  EffectReconciliationConfidence,
  EffectReconciliationOutcome,
  EffectRetryRecommendation,
} from '../effectReconciliation';
import { createExecutionGraphAuthority, type ExecutionGraphAuthority } from './executionGraph';
import { createJobResourceAuthority, type JobResourceAuthority } from './jobResourceAuthority';
import type { JobBudgetKind, JobCapabilities } from './jobResourceAuthority';
import { createJobProofAuthority, type JobProofAuthority } from './jobProofAuthority';
import { createJobEventProjectionAuthority, type JobEventProjectionAuthority } from './jobEventProjection';
import {
  createContinuityCheckpointAuthority,
  type ContinuityCheckpointAuthority,
} from '../continuityCheckpoint';
import { createRepositorySnapshotAuthority, type RepositorySnapshotAuthority } from '../codebase/repositorySnapshotAuthority';
import {
  createSafeChangeAuthority,
  type SafeChangeAuthority,
  type SafeChangeIo,
} from '../codebase/safeChangeAuthority';
import {
  createStructuredValidationAuthority,
  type StructuredValidationAuthority,
} from '../codebase/structuredValidationAuthority';
import {
  createGitEffectAuthority,
  type GitEffectAuthority,
  type GitEffectIo,
} from '../codebase/gitEffectAuthority';
import {
  createRepositoryUnderstandingAuthority,
  type RepositoryUnderstandingAuthority,
} from '../codebase/repositoryUnderstandingAuthority';
import { createWorkerAuthority, type WorkerAuthority } from '../worker/workerAuthority';
import {
  createWorkerProviderCallAuthority,
  type WorkerProviderCallAuthority,
} from '../worker/workerProviderCallAuthority';
import {
  createBrowserSessionAuthority,
  type BrowserSessionAuthority,
} from '../browser/browserSessionAuthority';
import {
  createExternalCodingSessionAuthority,
  type ExternalCodingSessionAuthority,
} from '../coding/sessionAuthority';
import { terminatePersistedExternalCodingProcess } from '../coding/processHost';
import {
  createExternalCodingWorkspaceAuthority,
  type ExternalCodingWorkspaceAuthority,
} from '../coding/workspaceAuthority';
import {
  createExternalCodingMutationAuthority,
  type ExternalCodingMutationAuthority,
} from '../coding/mutationAuthority';
import {
  createExternalCodingPromotionAuthority,
  type ExternalCodingPromotionAuthority,
} from '../coding/promotionAuthority';
import {
  createSkillIntelligenceAuthority,
  type SkillIntelligenceAuthority,
  type SkillIntelligenceAuthorityOptions,
} from '../skillIntelligence';
import {
  createExternalAuthority,
  type ExternalAuthority,
} from '../external/externalAuthority';

export type JobStatus =
  | 'queued' | 'running' | 'waiting' | 'paused' | 'cancelling'
  | 'cancelled' | 'completed' | 'failed' | 'blocked' | 'unknown'
  | 'crashed' | 'recovering' | 'dead_letter';

export type AttemptStatus =
  | 'queued' | 'leased' | 'running' | 'waiting' | 'succeeded'
  | 'failed' | 'cancelled' | 'timed_out' | 'crashed' | 'unknown';

export type TransitionConflict =
  | 'not_found' | 'state_version' | 'illegal_transition' | 'terminal_state'
  | 'stale_fence' | 'lease_held' | 'lease_expired';

export interface JobRecord {
  id: string;
  status: string;
  stateVersion: number;
  activeAttemptId: string | null;
  rootJobId: string;
  parentJobId: string | null;
  /** Terminal Job whose explicit user retry created this new Job. */
  retryOfJobId?: string | null;
  sessionId: string;
  goal: string;
  entryPoint: string | null;
  source: string | null;
  workspaceId?: string | null;
  terminalAt: number | null;
  terminalOutcome: string | null;
  finishReason: string | null;
  nextEventSequence: number;
  repositorySnapshotId?: string | null;
  automationId?: string | null;
  automationRevisionId?: string | null;
  automationOccurrenceId?: string | null;
}

export interface AttemptRecord {
  rowId: number;
  id: string;
  jobId: string | null;
  status: string;
  attemptNumber: number;
  generation: number;
  stateVersion: number;
  leaseId: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  leaseHeartbeatAt: number | null;
  fenceToken: string | null;
  recoveryOfAttemptId: string | null;
  repositorySnapshotId?: string | null;
}

export interface JobEventRecord {
  eventId: number;
  jobSequence: number;
  jobId: string;
  attemptId: string | null;
  type: string;
  payload: Record<string, unknown> | null;
  producer: string | null;
  generation: number | null;
  idempotencyKey: string;
  createdAt: number;
}

export interface SubmitJobCommand {
  entryPoint: string;
  source: string;
  sessionId: string;
  workspaceId?: string | null;
  principalId?: string | null;
  instanceId: string;
  idempotencyNamespace: string;
  idempotencyKey?: string;
  requestFingerprint?: string;
  goal: string;
  title?: string;
  channelId?: string | null;
  parentJobId?: string | null;
  rootJobId?: string | null;
  triggerEventId?: number | null;
  automationId?: string | null;
  automationRevisionId?: string | null;
  automationOccurrenceId?: string | null;
  childContract?: {
    required?: boolean;
    workerId: string;
    capabilities: readonly string[];
    allowedResources: Record<string, unknown>;
    budget: Record<string, unknown>;
  };
  resourcePolicy?: {
    budgets?: Partial<Record<JobBudgetKind, number | null>>;
    capabilities?: JobCapabilities;
  };
}

export interface ChildJobContractRecord {
  childJobId: string;
  parentJobId: string;
  required: boolean;
  workerId: string;
  capabilities: string[];
  allowedResources: Record<string, unknown>;
  budget: Record<string, unknown>;
  resultAttemptId: string | null;
  resultGeneration: number | null;
  resultStatus: string | null;
  evidence: unknown;
  evidenceHandles: unknown[];
}

export interface AdmissionResult {
  jobId: string;
  attemptId: string;
  runId: number;
  reused: boolean;
}

export interface RetryAdmissionResult extends AdmissionResult {
  originalJobId: string;
  generation: number;
}

export type RetryNotAllowedReason =
  | 'not_found'
  | 'not_terminal'
  | 'completed'
  | 'reconciliation_required'
  | 'delegated_job';

export interface TransitionResult {
  applied: boolean;
  stateVersion?: number;
  conflict?: TransitionConflict;
  duplicate?: boolean;
  effectId?: string;
  existingToolCallId?: string;
  existingToolCallState?: string;
  existingEffectState?: string;
}

export interface EffectReconciliationRecord {
  reconciliationId: string;
  effectId: string;
  jobId: string;
  attemptId: string;
  generation: number;
  outcome: EffectReconciliationOutcome;
  confidence: EffectReconciliationConfidence;
  evidence: Record<string, unknown>;
  retryRecommendation: EffectRetryRecommendation;
  humanResolutionRequired: boolean;
  createdAt: number;
}

export interface EffectForReconciliation {
  effectId: string;
  jobId: string;
  attemptId: string;
  generation: number;
  kind: string;
  target: string | null;
  retrySafety: EffectRetrySafety;
  idempotencyKey: string | null;
  reconciliationData: EffectReconciliationData | null;
  effectState: string;
}

export interface LeaseResult extends TransitionResult {
  acquired: boolean;
  leaseId?: string;
  fenceToken?: string;
  generation?: number;
}

export interface JobEngine {
  readonly graph: ExecutionGraphAuthority;
  readonly worker: WorkerAuthority;
  readonly workerProviderCalls: WorkerProviderCallAuthority;
  /** Durable external coding sessions bound to exact Worker and child Attempt authority. */
  readonly coding: ExternalCodingSessionAuthority;
  /** Isolated Git worktree leases for external coding sessions. */
  readonly codingWorkspaces: ExternalCodingWorkspaceAuthority;
  /** Independent post-execution workspace reconciliation. */
  readonly codingMutations: ExternalCodingMutationAuthority;
  /** Human-reviewed, target-revalidated promotion of isolated coding changes. */
  readonly codingPromotions: ExternalCodingPromotionAuthority;
  readonly resources: JobResourceAuthority;
  readonly proof: JobProofAuthority;
  readonly projection: JobEventProjectionAuthority;
  readonly repository: RepositorySnapshotAuthority;
  readonly changes: SafeChangeAuthority;
  readonly validation: StructuredValidationAuthority;
  readonly gitEffects: GitEffectAuthority;
  readonly understanding: RepositoryUnderstandingAuthority;
  /** Durable browser authority bound to this engine's Job and Attempt ledger. */
  readonly browser: BrowserSessionAuthority;
  /** Durable reviewed SkillVersion learning and runtime attribution. */
  readonly skillIntelligence: SkillIntelligenceAuthority;
  /** Shared durable trust and remote-task observation authority. */
  readonly external: ExternalAuthority;
  /** Canonical durable continuity projection for this JobEngine. Optional only
   * for narrow legacy test doubles; production engines always provide it. */
  readonly continuity?: ContinuityCheckpointAuthority;
  submitJob(command: SubmitJobCommand): AdmissionResult;
  retryJob(command: {
    originalJobId: string;
    instanceId: string;
    idempotencyNamespace: string;
    idempotencyKey: string;
    triggerEventId?: number | null;
    producer: string;
    now?: number;
  }): RetryAdmissionResult;
  getJob(jobId: string): JobRecord | null;
  getVerificationFailure(jobId: string): string | null;
  listJobs(filters?: {
    sessionId?: string;
    status?: string;
    rootJobId?: string;
    entryPoint?: string;
    terminal?: boolean;
    limit?: number;
  }): JobRecord[];
  getAttempt(attemptId: string): AttemptRecord | null;
  listAttempts(jobId: string): AttemptRecord[];
  listEvents(jobId: string, afterSequence?: number): JobEventRecord[];
  getChildContract(childJobId: string): ChildJobContractRecord | null;
  listChildContracts(parentJobId: string): ChildJobContractRecord[];
  recordChildResult(command: {
    childJobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    status: string;
    evidence: unknown;
    evidenceHandles: unknown[];
    producer: string;
    idempotencyKey: string;
    now?: number;
  }): TransitionResult;
  appendJobEvent(command: {
    jobId: string;
    attemptId: string;
    generation: number;
    type: string;
    payload?: Record<string, unknown> | null;
    producer: string;
    idempotencyKey: string;
    causationId?: string | null;
    correlationId?: string | null;
  }): { applied: boolean; duplicate: boolean; jobSequence?: number; conflict?: 'not_found' | 'stale_generation' };
  transitionJob(command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    expectedStateVersion: number;
    to: JobStatus;
    eventIdempotencyKey: string;
    producer: string;
    finishReason?: string | null;
    terminalOutcome?: string | null;
    payload?: Record<string, unknown> | null;
    now?: number;
  }): TransitionResult;
  finalizeJob(command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    expectedStateVersion: number;
    status: 'completed' | 'failed' | 'cancelled';
    outcome: string;
    finishReason: string;
    evidence: unknown;
    jobCard?: {
      filesTouched?: string[];
      sideEffects?: unknown[];
      failureState?: unknown | null;
      permissions?: Record<string, unknown> | null;
      constraints?: Record<string, unknown> | null;
    };
    eventIdempotencyKey: string;
    producer: string;
    now?: number;
  }): TransitionResult;
  cancelJob(command: {
    jobId: string;
    reason: string;
    producer: string;
    eventIdempotencyKey: string;
    now?: number;
  }): TransitionResult;
  pauseJob(command: {
    jobId: string;
    reason: string;
    producer: string;
    eventIdempotencyKey: string;
    now?: number;
  }): TransitionResult;
  resumeJob(command: {
    jobId: string;
    instanceId: string;
    triggerReason: string;
    producer: string;
    eventIdempotencyKey: string;
    now?: number;
  }): { attemptId: string; runId: number; attemptNumber: number; generation: number };
  transitionAttempt(command: {
    attemptId: string;
    expectedStateVersion: number;
    generation: number;
    fenceToken: string;
    to: AttemptStatus;
    eventIdempotencyKey: string;
    producer: string;
    finishReason?: string | null;
    payload?: Record<string, unknown> | null;
    now?: number;
  }): TransitionResult;
  claimAttempt(command: {
    attemptId: string;
    ownerId: string;
    ttlMs: number;
    now?: number;
  }): LeaseResult;
  detachAttemptForHost(command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    ownerId: string;
    reason: string;
    producer: string;
    eventIdempotencyKey: string;
    now?: number;
  }): TransitionResult;
  reattachAttempt(command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    ownerId: string;
    ttlMs: number;
    now?: number;
  }): LeaseResult;
  renewAttemptLease(command: {
    attemptId: string;
    ownerId: string;
    generation: number;
    fenceToken: string;
    ttlMs: number;
    now?: number;
  }): TransitionResult;
  createRecoveryAttempt(command: {
    jobId: string;
    recoveryOfAttemptId: string;
    instanceId: string;
    triggerReason: string;
    eventIdempotencyKey: string;
    producer: string;
  }): { attemptId: string; runId: number; attemptNumber: number; generation: number };
  prepareToolCall(command: {
    toolCallId: string;
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    toolName: string;
    normalizedArgsDigest: string;
    riskTier: string;
    mutates: boolean;
    effect?: {
      classification: Exclude<EffectClassification, 'read_only'>;
      kind: string;
      target: string | null;
      retrySafety: EffectRetrySafety;
      idempotencySupported: boolean;
      idempotencyKey: string | null;
      reconciliationSupported: boolean;
      verificationSupported: boolean;
      approvalRequirement: EffectApprovalRequirement;
      approvalState: 'not_required' | 'pending';
      sensitiveFields: readonly string[];
      redactionRules: readonly string[];
      trusted: boolean;
      reconciliationData?: EffectReconciliationData | null;
    };
    modelCallId?: string | null;
    producer: string;
    now?: number;
  }): TransitionResult;
  resolveToolCallApproval(command: {
    toolCallId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    state: 'not_required' | 'pending' | 'approved' | 'denied' | 'interrupted' | 'timed_out' | 'blocked';
    approvalId?: string | null;
    actionDigest?: string | null;
    producer: string;
    now?: number;
  }): TransitionResult;
  startToolCall(command: {
    toolCallId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    producer: string;
    now?: number;
  }): TransitionResult;
  completeToolCall(command: {
    toolCallId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    state: 'completed' | 'failed' | 'cancelled' | 'unknown';
    sideEffectState?: 'committed' | 'failed' | 'unknown';
    resultRef?: string | null;
    verificationRef?: string | null;
    producer: string;
    now?: number;
  }): TransitionResult;
  attachToolVerification(command: {
    toolCallId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    verificationRef: string;
    producer: string;
    now?: number;
  }): TransitionResult;
  recordEffectReconciliation(command: {
    effectId: string;
    expectedJobStateVersion: number;
    outcome: EffectReconciliationOutcome;
    confidence: EffectReconciliationConfidence;
    evidence: Record<string, unknown>;
    retryRecommendation: EffectRetryRecommendation;
    humanResolutionRequired: boolean;
    producer: string;
    idempotencyKey: string;
    now?: number;
  }): TransitionResult;
  listEffectReconciliations(effectId: string): EffectReconciliationRecord[];
  listEffectsRequiringReconciliation(jobId: string): EffectForReconciliation[];
  reconcileHistoricalDeniedActions(command: { producer: string; now?: number }): number;
  recoverExpiredAttempts(command: {
    now?: number;
    instanceId: string;
    producer: string;
    maxCrashes: number;
    reconcileWorkerAttempt?: (input: {
      childJobId: string;
      childAttemptId: string;
      childGeneration: number;
      now: number;
    }) => WorkerAttemptReconciliationSummary;
  }): Array<{
    jobId: string;
    expiredAttemptId: string;
    recoveryAttemptId?: string;
    decision: 'retry' | 'ask_user' | 'dead_letter';
    workerReconciliation?: WorkerAttemptReconciliationSummary;
  }>;
}

export interface WorkerAttemptReconciliationSummary {
  calls: number;
  retrySafety: 'safe' | 'unsafe' | 'blocked_unknown' | 'not_applicable';
  outcomeKnowledge: string[];
  recoveryMode?: 'adopt_completed_result';
}

export interface CreateJobEngineOptions {
  db: Db;
  safeChangeIo?: SafeChangeIo;
  gitEffectIo?: GitEffectIo;
  skillIntelligence?: Omit<SkillIntelligenceAuthorityOptions, 'db'>;
}

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(readonly namespace: string, readonly key: string) {
    super(`Idempotency key conflict in namespace ${namespace}`);
    this.name = 'IdempotencyConflictError';
  }
}

export class RetryNotAllowedError extends Error {
  readonly code = 'RETRY_NOT_ALLOWED';
  constructor(readonly reason: RetryNotAllowedReason, message: string) {
    super(message);
    this.name = 'RetryNotAllowedError';
  }
}

interface JobSqlRow {
  id: string;
  status: string;
  state_version: number;
  active_attempt_id: string | null;
  root_job_id: string | null;
  parent_task_id: string | null;
  retry_of_job_id: string | null;
  session_id: string;
  goal: string;
  entry_point: string | null;
  source: string | null;
  workspace_id: string | null;
  terminal_at: number | null;
  terminal_outcome: string | null;
  finish_reason: string | null;
  next_event_sequence: number;
  repository_snapshot_id: string | null;
  automation_id: string | null;
  automation_revision_id: string | null;
  automation_occurrence_id: string | null;
}

interface AttemptSqlRow {
  id: number;
  attempt_id: string;
  task_id: string | null;
  status: string;
  attempt_number: number;
  generation: number;
  state_version: number;
  lease_id: string | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  lease_heartbeat_at: number | null;
  fence_token: string | null;
  recovery_of_attempt_id: string | null;
  session_id: string;
  repository_snapshot_id: string | null;
}

interface ToolCallSqlRow {
  tool_call_id: string;
  job_id: string;
  attempt_id: string;
  generation: number;
  tool_name: string;
  normalized_args_digest: string;
  mutates: number;
  state: string;
  side_effect_id: string | null;
  verification_ref: string | null;
}

const JOB_TERMINAL = new Set<string>([
  'cancelled', 'completed', 'failed', 'dead_letter',
  'completed_unverified', 'verification_failed', 'abandoned',
]);

const ATTEMPT_TERMINAL = new Set<string>([
  'succeeded', 'completed', 'failed', 'cancelled', 'timed_out', 'crashed', 'unknown', 'interrupted',
]);

const JOB_TRANSITIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  pending: new Set(['queued', 'running', 'cancelled', 'failed']),
  active: new Set(['running', 'waiting', 'paused', 'cancelling', 'cancelled', 'completed', 'failed', 'blocked', 'unknown', 'crashed', 'pending_verification']),
  pending_verification: new Set(['completed', 'completed_unverified', 'verification_failed', 'failed', 'cancelled']),
  queued: new Set(['running', 'cancelling', 'cancelled', 'failed', 'blocked', 'crashed']),
  running: new Set(['waiting', 'paused', 'cancelling', 'cancelled', 'completed', 'failed', 'blocked', 'unknown', 'crashed']),
  waiting: new Set(['running', 'paused', 'cancelling', 'cancelled', 'failed', 'blocked', 'unknown', 'crashed']),
  paused: new Set(['cancelling', 'cancelled', 'recovering']),
  cancelling: new Set(['cancelled', 'failed', 'unknown']),
  blocked: new Set(['recovering', 'cancelled', 'dead_letter']),
  unknown: new Set(['recovering', 'failed', 'dead_letter']),
  crashed: new Set(['recovering', 'failed', 'dead_letter']),
  recovering: new Set(['queued', 'running', 'blocked', 'failed', 'dead_letter']),
  interrupted: new Set(['recovering', 'failed', 'dead_letter']),
  blocked_needs_user: new Set(['recovering', 'cancelled', 'abandoned']),
};

const ATTEMPT_TRANSITIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  queued: new Set(['leased', 'cancelled', 'failed', 'crashed']),
  leased: new Set(['running', 'waiting', 'succeeded', 'failed', 'cancelled', 'timed_out', 'crashed', 'unknown']),
  running: new Set(['waiting', 'succeeded', 'failed', 'cancelled', 'timed_out', 'crashed', 'unknown']),
  waiting: new Set(['running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'crashed', 'unknown']),
};

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function fingerprintOf(command: SubmitJobCommand): string {
  if (command.requestFingerprint) return command.requestFingerprint;
  return createHash('sha256')
    .update(JSON.stringify({
      entryPoint: command.entryPoint,
      source: command.source,
      sessionId: command.sessionId,
      workspaceId: command.workspaceId ?? null,
      principalId: command.principalId ?? null,
      goal: command.goal,
      parentJobId: command.parentJobId ?? null,
      automationId: command.automationId ?? null,
      automationRevisionId: command.automationRevisionId ?? null,
      automationOccurrenceId: command.automationOccurrenceId ?? null,
    }))
    .digest('hex');
}

type SubmitJobInternalCommand = SubmitJobCommand & { retryOfJobId?: string | null };

const RECONCILIATION_EVIDENCE_KEYS = new Set([
  'reason', 'effectKind', 'exists', 'size', 'mtimeMs', 'contentSha256',
  'processId', 'running', 'finalUrl', 'externalId', 'receiptId', 'registry',
  'packageName', 'version', 'integrity', 'status', 'before', 'after',
]);

function sanitizeReconciliationEvidence(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth >= 2) return undefined;
  const sanitized: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (!RECONCILIATION_EVIDENCE_KEYS.has(key)) continue;
    const safe = sanitizeReconciliationEvidence(nested, depth + 1);
    if (safe !== undefined) sanitized[key] = safe;
  }
  return sanitized;
}

function mapJob(row: JobSqlRow): JobRecord {
  return {
    id: row.id,
    status: row.status,
    stateVersion: row.state_version,
    activeAttemptId: row.active_attempt_id,
    rootJobId: row.root_job_id ?? row.id,
    parentJobId: row.parent_task_id,
    retryOfJobId: row.retry_of_job_id,
    sessionId: row.session_id,
    goal: row.goal,
    entryPoint: row.entry_point,
    source: row.source,
    workspaceId: row.workspace_id,
    terminalAt: row.terminal_at,
    terminalOutcome: row.terminal_outcome,
    finishReason: row.finish_reason,
    nextEventSequence: row.next_event_sequence,
    repositorySnapshotId: row.repository_snapshot_id,
    automationId: row.automation_id,
    automationRevisionId: row.automation_revision_id,
    automationOccurrenceId: row.automation_occurrence_id,
  };
}

function mapAttempt(row: AttemptSqlRow): AttemptRecord {
  return {
    rowId: row.id,
    id: row.attempt_id,
    jobId: row.task_id,
    status: row.status,
    attemptNumber: row.attempt_number,
    generation: row.generation,
    stateVersion: row.state_version,
    leaseId: row.lease_id,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    leaseHeartbeatAt: row.lease_heartbeat_at,
    fenceToken: row.fence_token,
    recoveryOfAttemptId: row.recovery_of_attempt_id,
    repositorySnapshotId: row.repository_snapshot_id,
  };
}

function isLegal(
  transitions: Readonly<Record<string, ReadonlySet<string>>>,
  from: string,
  to: string,
): boolean {
  return from === to || transitions[from]?.has(to) === true;
}

function parseArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

const SENSITIVE_EVENT_KEY = /(?:authorization|api[_-]?key|token|secret|password|credential|cookie)/i;
function redactEventPayload(value: unknown, key = '', depth = 0): unknown {
  if (SENSITIVE_EVENT_KEY.test(key)) return '[redacted]';
  if (depth > 5) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactEventPayload(item, '', depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .slice(0, 100)
      .map(([nestedKey, nested]) => [nestedKey, redactEventPayload(nested, nestedKey, depth + 1)]));
  }
  if (typeof value === 'string' && /(?:bearer\s+[a-z0-9._-]{12,}|(?:sk|gsk|ghp)_[a-z0-9_-]{12,})/i.test(value)) {
    return '[redacted]';
  }
  return value;
}

export function createJobEngine(opts: CreateJobEngineOptions): JobEngine {
  const { db } = opts;
  const graph = createExecutionGraphAuthority(db);
  const resources = createJobResourceAuthority(db);
  const proof = createJobProofAuthority(db);
  const projection = createJobEventProjectionAuthority(db);
  const skillIntelligence = createSkillIntelligenceAuthority({
    db,
    enabled: false,
    ownerId: 'local-owner',
    defaultScopeId: 'local',
    ...opts.skillIntelligence,
  });

  const getJobRow = (jobId: string): JobSqlRow | undefined => db.prepare(
    `SELECT id, status, state_version, active_attempt_id, root_job_id,
            parent_task_id, retry_of_job_id, session_id, goal, entry_point, source, workspace_id,
            terminal_at, terminal_outcome, finish_reason, next_event_sequence,
            repository_snapshot_id, automation_id, automation_revision_id,
            automation_occurrence_id
       FROM tasks WHERE id = ?`,
  ).get(jobId) as JobSqlRow | undefined;

  const getAttemptRow = (attemptId: string): AttemptSqlRow | undefined => db.prepare(
    `SELECT id, attempt_id, task_id, status, attempt_number, generation,
            state_version, lease_id, lease_owner, lease_expires_at,
            lease_heartbeat_at, fence_token, recovery_of_attempt_id, session_id,
            repository_snapshot_id
       FROM runs WHERE attempt_id = ?`,
  ).get(attemptId) as AttemptSqlRow | undefined;

  const getToolCallRow = (toolCallId: string): ToolCallSqlRow | undefined => db.prepare(
    `SELECT tool_call_id, job_id, attempt_id, generation, tool_name,
            normalized_args_digest, mutates, state, side_effect_id, verification_ref
       FROM tool_calls WHERE tool_call_id = ?`,
  ).get(toolCallId) as ToolCallSqlRow | undefined;

  const activeFence = (
    attemptId: string,
    generation: number,
    fenceToken: string,
    now = Date.now(),
  ): AttemptSqlRow | null => {
    const attempt = getAttemptRow(attemptId);
    if (
      !attempt
      || !attempt.task_id
      || attempt.generation !== generation
      || attempt.fence_token !== fenceToken
      || ATTEMPT_TERMINAL.has(attempt.status)
      || attempt.lease_expires_at === null
      || attempt.lease_expires_at <= now
    ) return null;
    return attempt;
  };
  let worker!: WorkerAuthority;
  let workerProviderCalls!: WorkerProviderCallAuthority;
  let coding!: ExternalCodingSessionAuthority;
  let codingWorkspaces!: ExternalCodingWorkspaceAuthority;
  let codingMutations!: ExternalCodingMutationAuthority;
  let codingPromotions!: ExternalCodingPromotionAuthority;

  const existingEvent = (jobId: string, key: string): { id: number; job_sequence: number } | undefined => db.prepare(
    'SELECT id, job_sequence FROM run_events WHERE job_id = ? AND idempotency_key = ?',
  ).get(jobId, key) as { id: number; job_sequence: number } | undefined;

  const appendEvent = (event: {
    jobId: string;
    runId: number;
    attemptId: string | null;
    generation: number | null;
    type: string;
    payload?: Record<string, unknown> | null;
    producer: string;
    idempotencyKey: string;
    causationId?: string | null;
    correlationId?: string | null;
  }): { eventId: number; jobSequence: number; duplicate: boolean } => {
    const duplicate = existingEvent(event.jobId, event.idempotencyKey);
    if (duplicate) return { eventId: duplicate.id, jobSequence: duplicate.job_sequence, duplicate: true };

    const allocated = db.prepare(
      `UPDATE tasks
          SET next_event_sequence = next_event_sequence + 1
        WHERE id = ?
        RETURNING next_event_sequence - 1 AS job_sequence`,
    ).get(event.jobId) as { job_sequence: number } | undefined;
    if (!allocated) throw new Error(`Job not found: ${event.jobId}`);
    const jobSequence = allocated.job_sequence;
    const runSequence = db.prepare(
      `UPDATE runs
          SET next_event_sequence = next_event_sequence + 1
        WHERE id = ?
        RETURNING next_event_sequence - 1 AS run_sequence`,
    ).get(event.runId) as { run_sequence: number } | undefined;
    if (!runSequence) throw new Error(`Attempt row not found: ${event.runId}`);
    const now = Date.now();
    const payload = JSON.stringify(redactEventPayload(event.payload ?? null));
    const inserted = db.prepare(
      `INSERT INTO run_events (
         run_id, session_id, seq, ts, category, kind, name, payload,
         visibility, source, schema_version,
         job_id, attempt_id, job_sequence, producer, generation,
         causation_id, correlation_id, idempotency_key
       ) VALUES (
         ?, (SELECT session_id FROM runs WHERE id = ?), ?, ?, 'job', ?, ?, ?,
         'system', ?, 2,
         ?, ?, ?, ?, ?, ?, ?, ?
       )`,
    ).run(
      event.runId,
      event.runId,
      runSequence.run_sequence,
      now,
      event.type,
      event.type,
      payload,
      event.producer,
      event.jobId,
      event.attemptId,
      jobSequence,
      event.producer,
      event.generation,
      event.causationId ?? null,
      event.correlationId ?? null,
      event.idempotencyKey,
    );
    return { eventId: Number(inserted.lastInsertRowid), jobSequence, duplicate: false };
  };

  const submitTx = db.transaction((command: SubmitJobInternalCommand): AdmissionResult => {
    const key = command.idempotencyKey ?? randomId('internal');
    const fingerprint = fingerprintOf(command);
    const existing = db.prepare(
      `SELECT id, request_fingerprint, active_attempt_id
         FROM tasks
        WHERE idempotency_namespace = ? AND idempotency_key = ?`,
    ).get(command.idempotencyNamespace, key) as {
      id: string;
      request_fingerprint: string | null;
      active_attempt_id: string | null;
    } | undefined;
    if (existing) {
      if (existing.request_fingerprint !== fingerprint) {
        throw new IdempotencyConflictError(command.idempotencyNamespace, key);
      }
      const attempt = existing.active_attempt_id ? getAttemptRow(existing.active_attempt_id) : undefined;
      if (!attempt) throw new Error(`Job ${existing.id} has no active Attempt`);
      return { jobId: existing.id, attemptId: attempt.attempt_id, runId: attempt.id, reused: true };
    }

    const now = Date.now();
    const jobId = randomId('task');
    const attemptId = randomId('attempt');
    const rootJobId = command.rootJobId ?? command.parentJobId ?? jobId;
    db.prepare(
      `INSERT INTO tasks (
         id, title, goal, status, created_at, updated_at,
         channel_id, session_id, parent_task_id, retry_of_job_id, trace_ids, artifact_ids,
         state_version, active_attempt_id, root_job_id,
         idempotency_namespace, idempotency_key, request_fingerprint,
         entry_point, source, workspace_id, principal_id,
         recovery_state, crash_count, next_event_sequence,
         automation_id, automation_revision_id, automation_occurrence_id
       ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, '[]', '[]',
                 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', 0, 1, ?, ?, ?)`,
    ).run(
      jobId,
      (command.title ?? command.goal).slice(0, 80),
      command.goal,
      now,
      now,
      command.channelId ?? null,
      command.sessionId,
      command.parentJobId ?? null,
      command.retryOfJobId ?? null,
      attemptId,
      rootJobId,
      command.idempotencyNamespace,
      key,
      fingerprint,
      command.entryPoint,
      command.source,
      command.workspaceId ?? null,
      command.principalId ?? null,
      command.automationId ?? null,
      command.automationRevisionId ?? null,
      command.automationOccurrenceId ?? null,
    );
    const inserted = db.prepare(
      `INSERT INTO runs (
         trigger_event_id, session_id, instance_id, status, started_at,
         resume_pending, task_id, attempt_id, attempt_number, generation,
         state_version, trigger_reason
       ) VALUES (?, ?, ?, 'queued', ?, 0, ?, ?, 1, 1, 0, 'submission')`,
    ).run(
      command.triggerEventId ?? null,
      command.sessionId,
      command.instanceId,
      now,
      jobId,
      attemptId,
    );
    const runId = Number(inserted.lastInsertRowid);
    appendEvent({
      jobId, runId, attemptId, generation: 1,
      type: 'job.submitted', producer: command.source,
      idempotencyKey: `job-submitted:${jobId}`,
      payload: { entryPoint: command.entryPoint, source: command.source },
    });
    appendEvent({
      jobId, runId, attemptId, generation: 1,
      type: 'attempt.created', producer: command.source,
      idempotencyKey: `attempt-created:${attemptId}`,
      payload: { attemptNumber: 1, triggerReason: 'submission' },
    });
    if (command.childContract) {
      if (!command.parentJobId) throw new Error('Child Job contract requires a parent Job');
      db.prepare(
        `INSERT INTO child_job_contracts (
           child_job_id, parent_job_id, required, worker_id,
           capabilities_json, allowed_resources_json, budget_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        jobId,
        command.parentJobId,
        command.childContract.required === false ? 0 : 1,
        command.childContract.workerId,
        JSON.stringify([...command.childContract.capabilities]),
        JSON.stringify(command.childContract.allowedResources),
        JSON.stringify(command.childContract.budget),
        now,
        now,
      );
      appendEvent({
        jobId, runId, attemptId, generation: 1,
        type: 'worker.assigned', producer: command.source,
        idempotencyKey: `worker-assigned:${jobId}`,
        payload: { workerId: command.childContract.workerId, parentJobId: command.parentJobId },
      });
    }
    if (command.resourcePolicy) {
      resources.configure({
        jobId,
        budgets: command.resourcePolicy.budgets,
        capabilities: command.resourcePolicy.capabilities,
        now,
      });
    }
    return { jobId, attemptId, runId, reused: false };
  }).immediate;

  type RetrySourceRow = JobSqlRow & {
    title: string;
    channel_id: string | null;
    principal_id: string | null;
    request_fingerprint: string | null;
  };

  const retryJobTx = db.transaction((command: Parameters<JobEngine['retryJob']>[0]): RetryAdmissionResult => {
    const original = db.prepare('SELECT * FROM tasks WHERE id = ?').get(command.originalJobId) as RetrySourceRow | undefined;
    if (!original) throw new RetryNotAllowedError('not_found', 'The original work no longer exists.');
    if (original.parent_task_id) {
      throw new RetryNotAllowedError('delegated_job', 'Delegated child work cannot be retried from the Workbench.');
    }
    if (!JOB_TERMINAL.has(original.status)) {
      throw new RetryNotAllowedError('not_terminal', 'Only finished work can be retried as a new Job.');
    }
    if (['completed', 'completed_unverified'].includes(original.status)) {
      throw new RetryNotAllowedError('completed', 'Completed work does not need to be retried.');
    }
    if (!['cancelled', 'failed', 'dead_letter', 'verification_failed'].includes(original.status)) {
      throw new RetryNotAllowedError('not_terminal', 'This outcome must be reviewed before it can be retried.');
    }
    const unresolved = db.prepare(
      `SELECT 1 FROM side_effect_ledger
        WHERE job_id = ? AND reconciliation_required = 1
          AND effect_state IN ('unknown','partial','started','committed')
        LIMIT 1`,
    ).get(original.id);
    if (unresolved) {
      throw new RetryNotAllowedError(
        'reconciliation_required',
        'The previous external effect must be reconciled before retrying.',
      );
    }

    const key = command.idempotencyKey.trim();
    if (!key) throw new IdempotencyConflictError(command.idempotencyNamespace, command.idempotencyKey);
    const fingerprint = createHash('sha256').update(`retry:${original.id}`).digest('hex');
    const existing = db.prepare(
      `SELECT id, retry_of_job_id, request_fingerprint
         FROM tasks WHERE idempotency_namespace = ? AND idempotency_key = ?`,
    ).get(command.idempotencyNamespace, key) as {
      id: string; retry_of_job_id: string | null; request_fingerprint: string | null;
    } | undefined;
    if (existing) {
      if (existing.retry_of_job_id !== original.id || existing.request_fingerprint !== fingerprint) {
        throw new IdempotencyConflictError(command.idempotencyNamespace, key);
      }
      const attempt = db.prepare(
        `SELECT id, attempt_id, generation FROM runs
          WHERE task_id = ? ORDER BY attempt_number DESC, id DESC LIMIT 1`,
      ).get(existing.id) as { id: number; attempt_id: string; generation: number } | undefined;
      if (!attempt) throw new Error(`Retry Job ${existing.id} has no Attempt`);
      return {
        originalJobId: original.id, jobId: existing.id, attemptId: attempt.attempt_id,
        runId: attempt.id, generation: attempt.generation, reused: true,
      };
    }

    const budgetRows = db.prepare(
      'SELECT kind, limit_value FROM job_budgets WHERE job_id = ? ORDER BY kind',
    ).all(original.id) as Array<{ kind: JobBudgetKind; limit_value: number | null }>;
    const capabilityRow = db.prepare('SELECT * FROM job_capability_sets WHERE job_id = ?')
      .get(original.id) as Record<string, string> | undefined;
    const capabilityList = (column: string): string[] => capabilityRow
      ? parseArray(capabilityRow[column]).filter((value): value is string => typeof value === 'string')
      : [];
    const resourcePolicy = budgetRows.length > 0 || capabilityRow
      ? {
          budgets: Object.fromEntries(budgetRows.map((row) => [row.kind, row.limit_value])) as Partial<Record<JobBudgetKind, number | null>>,
          ...(capabilityRow ? { capabilities: {
            tools: capabilityList('allowed_tools_json'),
            paths: capabilityList('allowed_paths_json'),
            hosts: capabilityList('allowed_hosts_json'),
            applications: capabilityList('allowed_applications_json'),
            connections: capabilityList('allowed_connections_json'),
            accounts: capabilityList('allowed_accounts_json'),
            workers: capabilityList('allowed_workers_json'),
            effectKinds: capabilityList('allowed_effect_kinds_json'),
          } satisfies JobCapabilities } : {}),
        }
      : undefined;
    const admitted = submitTx({
      entryPoint: original.entry_point ?? 'retry',
      source: original.source ?? command.producer,
      sessionId: original.session_id,
      workspaceId: original.workspace_id,
      principalId: original.principal_id,
      instanceId: command.instanceId,
      idempotencyNamespace: command.idempotencyNamespace,
      idempotencyKey: key,
      requestFingerprint: fingerprint,
      goal: original.goal,
      title: original.title,
      channelId: original.channel_id,
      triggerEventId: command.triggerEventId ?? null,
      retryOfJobId: original.id,
      ...(resourcePolicy ? { resourcePolicy } : {}),
    });
    appendEvent({
      jobId: admitted.jobId, runId: admitted.runId, attemptId: admitted.attemptId,
      generation: 1, type: 'job.retried', producer: command.producer,
      idempotencyKey: `job-retried:${admitted.jobId}`,
      payload: { retryOfJobId: original.id },
    });
    return { originalJobId: original.id, ...admitted, generation: 1 };
  }).immediate;

  type ChildContractRow = {
    child_job_id: string;
    parent_job_id: string;
    required: number;
    worker_id: string;
    capabilities_json: string;
    allowed_resources_json: string;
    budget_json: string;
    result_attempt_id: string | null;
    result_generation: number | null;
    result_status: string | null;
    evidence_json: string | null;
    evidence_handles_json: string | null;
  };
  const mapChildContract = (row: ChildContractRow): ChildJobContractRecord => ({
    childJobId: row.child_job_id,
    parentJobId: row.parent_job_id,
    required: row.required === 1,
    workerId: row.worker_id,
    capabilities: parseArray(row.capabilities_json).filter((value): value is string => typeof value === 'string'),
    allowedResources: parseRecord(row.allowed_resources_json),
    budget: parseRecord(row.budget_json),
    resultAttemptId: row.result_attempt_id,
    resultGeneration: row.result_generation,
    resultStatus: row.result_status,
    evidence: row.evidence_json === null ? null : JSON.parse(row.evidence_json),
    evidenceHandles: row.evidence_handles_json === null ? [] : parseArray(row.evidence_handles_json),
  });

  const recordChildResultTx = db.transaction((command: Parameters<JobEngine['recordChildResult']>[0]): TransitionResult => {
    if (existingEvent(command.childJobId, command.idempotencyKey)) return { applied: false, duplicate: true };
    const contract = db.prepare('SELECT * FROM child_job_contracts WHERE child_job_id = ?')
      .get(command.childJobId) as ChildContractRow | undefined;
    if (!contract) return { applied: false, conflict: 'not_found' };
    const parent = getJobRow(contract.parent_job_id);
    const child = getJobRow(command.childJobId);
    const attempt = getAttemptRow(command.attemptId);
    if (!parent || !child || !attempt || attempt.task_id !== child.id) return { applied: false, conflict: 'not_found' };
    if (JOB_TERMINAL.has(parent.status)) return { applied: false, conflict: 'terminal_state' };
    if (
      child.active_attempt_id !== command.attemptId
      || attempt.generation !== command.generation
      || attempt.fence_token !== command.fenceToken
    ) return { applied: false, conflict: 'stale_fence' };
    const changed = db.prepare(
      `UPDATE child_job_contracts
          SET result_attempt_id = ?, result_generation = ?, result_status = ?,
              evidence_json = ?, evidence_handles_json = ?, updated_at = ?
        WHERE child_job_id = ? AND result_attempt_id IS NULL`,
    ).run(
      command.attemptId,
      command.generation,
      command.status,
      JSON.stringify(command.evidence ?? null),
      JSON.stringify(command.evidenceHandles),
      command.now ?? Date.now(),
      command.childJobId,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'stale_fence' };
    appendEvent({
      jobId: command.childJobId,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'worker.result_recorded',
      payload: { status: command.status, handleCount: command.evidenceHandles.length },
      producer: command.producer,
      idempotencyKey: command.idempotencyKey,
    });
    return { applied: true };
  }).immediate;

  const appendJobEventTx = db.transaction((command: {
    jobId: string;
    attemptId: string;
    generation: number;
    type: string;
    payload?: Record<string, unknown> | null;
    producer: string;
    idempotencyKey: string;
    causationId?: string | null;
    correlationId?: string | null;
  }) => {
    const attempt = getAttemptRow(command.attemptId);
    if (!attempt || attempt.task_id !== command.jobId) {
      return { applied: false, duplicate: false, conflict: 'not_found' as const };
    }
    if (attempt.generation !== command.generation) {
      return { applied: false, duplicate: false, conflict: 'stale_generation' as const };
    }
    const appended = appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: command.type,
      payload: command.payload,
      producer: command.producer,
      idempotencyKey: command.idempotencyKey,
      causationId: command.causationId,
      correlationId: command.correlationId,
    });
    return {
      applied: !appended.duplicate,
      duplicate: appended.duplicate,
      jobSequence: appended.jobSequence,
    };
  }).immediate;

  const transitionJobTx = db.transaction((command: Parameters<JobEngine['transitionJob']>[0]): TransitionResult => {
    if (existingEvent(command.jobId, command.eventIdempotencyKey)) {
      return { applied: false, duplicate: true };
    }
    const job = getJobRow(command.jobId);
    if (!job) return { applied: false, conflict: 'not_found' };
    if (JOB_TERMINAL.has(job.status)) {
      return { applied: false, conflict: 'terminal_state', stateVersion: job.state_version };
    }
    if (!isLegal(JOB_TRANSITIONS, job.status, command.to)) {
      return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
    }
    const attempt = job.active_attempt_id ? getAttemptRow(job.active_attempt_id) : undefined;
    if (!attempt) return { applied: false, conflict: 'not_found' };
    if (
      attempt.attempt_id !== command.attemptId
      || attempt.generation !== command.generation
      || attempt.fence_token !== command.fenceToken
    ) {
      return { applied: false, conflict: 'stale_fence', stateVersion: job.state_version };
    }
    if (job.state_version !== command.expectedStateVersion) {
      return { applied: false, conflict: 'state_version', stateVersion: job.state_version };
    }
    if (
      !ATTEMPT_TERMINAL.has(attempt.status)
      && (attempt.lease_expires_at === null || attempt.lease_expires_at <= (command.now ?? Date.now()))
    ) {
      return { applied: false, conflict: 'lease_expired', stateVersion: job.state_version };
    }
    const nextVersion = job.state_version + 1;
    const terminal = JOB_TERMINAL.has(command.to);
    const changed = db.prepare(
      `UPDATE tasks
          SET status = ?, state_version = ?, updated_at = ?,
              terminal_at = CASE WHEN ? THEN ? ELSE terminal_at END,
              terminal_outcome = COALESCE(?, terminal_outcome),
              finish_reason = COALESCE(?, finish_reason)
        WHERE id = ? AND state_version = ? AND active_attempt_id = ?`,
    ).run(
      command.to,
      nextVersion,
      command.now ?? Date.now(),
      terminal ? 1 : 0,
      terminal ? (command.now ?? Date.now()) : null,
      command.terminalOutcome ?? null,
      command.finishReason ?? null,
      command.jobId,
      command.expectedStateVersion,
      command.attemptId,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'stale_fence' };
    appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: `job.${command.to}`,
      payload: command.payload,
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { applied: true, stateVersion: nextVersion };
  }).immediate;

  const transitionAttemptTx = db.transaction((command: Parameters<JobEngine['transitionAttempt']>[0]): TransitionResult => {
    const attempt = getAttemptRow(command.attemptId);
    if (!attempt || !attempt.task_id) return { applied: false, conflict: 'not_found' };
    if (existingEvent(attempt.task_id, command.eventIdempotencyKey)) {
      return { applied: false, duplicate: true };
    }
    if (attempt.generation !== command.generation || attempt.fence_token !== command.fenceToken) {
      return { applied: false, conflict: 'stale_fence', stateVersion: attempt.state_version };
    }
    if (ATTEMPT_TERMINAL.has(attempt.status)) {
      return { applied: false, conflict: 'terminal_state', stateVersion: attempt.state_version };
    }
    if (attempt.lease_expires_at === null || attempt.lease_expires_at <= (command.now ?? Date.now())) {
      return { applied: false, conflict: 'lease_expired', stateVersion: attempt.state_version };
    }
    if (attempt.state_version !== command.expectedStateVersion) {
      return { applied: false, conflict: 'state_version', stateVersion: attempt.state_version };
    }
    const owningJob = getJobRow(attempt.task_id);
    if (owningJob?.status === 'cancelling' && !['cancelled', 'failed', 'unknown'].includes(command.to)) {
      return { applied: false, conflict: 'illegal_transition', stateVersion: attempt.state_version };
    }
    if (!isLegal(ATTEMPT_TRANSITIONS, attempt.status, command.to)) {
      return { applied: false, conflict: 'illegal_transition', stateVersion: attempt.state_version };
    }
    const nextVersion = attempt.state_version + 1;
    const terminal = ATTEMPT_TERMINAL.has(command.to);
    const now = command.now ?? Date.now();
    const changed = db.prepare(
      `UPDATE runs
          SET status = ?, state_version = ?,
              finish_reason = COALESCE(?, finish_reason),
              completed_at = CASE WHEN ? THEN ? ELSE completed_at END,
              ended_at = CASE WHEN ? THEN ? ELSE ended_at END,
              lease_id = CASE WHEN ? THEN NULL ELSE lease_id END,
              lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
              lease_expires_at = CASE WHEN ? THEN NULL ELSE lease_expires_at END,
              lease_heartbeat_at = CASE WHEN ? THEN NULL ELSE lease_heartbeat_at END
        WHERE attempt_id = ? AND state_version = ? AND generation = ? AND fence_token = ?`,
    ).run(
      command.to,
      nextVersion,
      command.finishReason ?? null,
      terminal ? 1 : 0,
      terminal ? now : null,
      terminal ? 1 : 0,
      terminal ? now : null,
      terminal ? 1 : 0,
      terminal ? 1 : 0,
      terminal ? 1 : 0,
      terminal ? 1 : 0,
      command.attemptId,
      command.expectedStateVersion,
      command.generation,
      command.fenceToken,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'stale_fence' };
    appendEvent({
      jobId: attempt.task_id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: `attempt.${command.to}`,
      payload: command.payload,
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { applied: true, stateVersion: nextVersion };
  }).immediate;

  const finalizeJobTx = db.transaction((command: Parameters<JobEngine['finalizeJob']>[0]): TransitionResult => {
    if (existingEvent(command.jobId, command.eventIdempotencyKey)) {
      return { applied: false, duplicate: true };
    }
    const job = getJobRow(command.jobId);
    if (!job) return { applied: false, conflict: 'not_found' };
    if (JOB_TERMINAL.has(job.status)) {
      return { applied: false, conflict: 'terminal_state', stateVersion: job.state_version };
    }
    const attempt = job.active_attempt_id ? getAttemptRow(job.active_attempt_id) : undefined;
    if (!attempt) return { applied: false, conflict: 'not_found' };
    if (
      attempt.attempt_id !== command.attemptId
      || attempt.generation !== command.generation
      || attempt.fence_token !== command.fenceToken
    ) {
      return { applied: false, conflict: 'stale_fence', stateVersion: job.state_version };
    }
    if (job.state_version !== command.expectedStateVersion) {
      return { applied: false, conflict: 'state_version', stateVersion: job.state_version };
    }
    if (!isLegal(JOB_TRANSITIONS, job.status, command.status)) {
      return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
    }
    if (command.status === 'completed') {
      if (proof.hasRequiredClaims(command.jobId)) {
        const verdict = proof.getVerdict(command.jobId);
        if (!verdict || (command.outcome === 'verified' && verdict.verdict !== 'verified')) {
          return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
        }
      }
      const unacceptableChild = db.prepare(
        `SELECT 1 FROM child_job_contracts c
          JOIN tasks child ON child.id = c.child_job_id
         WHERE c.parent_job_id = ? AND c.required = 1
           AND (
             c.result_attempt_id IS NULL
             OR c.result_status <> 'completed'
             OR child.status <> 'completed'
           )
         LIMIT 1`,
      ).get(command.jobId);
      if (unacceptableChild) return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
      const pendingRequiredAutomationChild = db.prepare(
        `SELECT 1
           FROM run_events requested
          WHERE requested.job_id = ?
            AND requested.kind = 'automation.child_requested'
            AND COALESCE(json_extract(requested.payload, '$.required'), 1) = 1
            AND NOT EXISTS (
              SELECT 1
                FROM child_job_contracts contract
                JOIN runs child_run ON child_run.task_id = contract.child_job_id
               WHERE contract.parent_job_id = requested.job_id
                 AND child_run.trigger_event_id = CAST(json_extract(requested.payload, '$.triggerEventId') AS INTEGER)
            )
          LIMIT 1`,
      ).get(command.jobId);
      if (pendingRequiredAutomationChild) {
        return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
      }
      const unresolved = db.prepare(
        `SELECT 1 FROM side_effect_ledger
          WHERE job_id = ? AND reconciliation_required = 1
            AND effect_state IN ('unknown','partial','started','committed') LIMIT 1`,
      ).get(command.jobId);
      if (unresolved) return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
      const unfinishedGraph = db.prepare(
        `SELECT 1 FROM execution_graphs g
          JOIN execution_graph_nodes n ON n.graph_id = g.graph_id
         WHERE g.job_id = ? AND g.state = 'active' AND n.state <> 'succeeded' LIMIT 1`,
      ).get(command.jobId);
      if (unfinishedGraph) return { applied: false, conflict: 'illegal_transition', stateVersion: job.state_version };
    }
    if (
      !ATTEMPT_TERMINAL.has(attempt.status)
      && (attempt.lease_expires_at === null || attempt.lease_expires_at <= (command.now ?? Date.now()))
    ) {
      return { applied: false, conflict: 'lease_expired', stateVersion: job.state_version };
    }
    const stored = db.prepare(
      `SELECT files_touched, side_effects, failure_state, permissions, constraints
         FROM tasks WHERE id = ?`,
    ).get(command.jobId) as {
      files_touched: string;
      side_effects: string;
      failure_state: string | null;
      permissions: string | null;
      constraints: string | null;
    };
    const files = parseArray(stored.files_touched).filter((value): value is string => typeof value === 'string');
    for (const file of command.jobCard?.filesTouched ?? []) {
      if (!files.includes(file)) files.push(file);
    }
    const sideEffects = parseArray(stored.side_effects);
    const sideEffectKeys = new Set(sideEffects.map((value) => JSON.stringify(value)));
    for (const effect of command.jobCard?.sideEffects ?? []) {
      const key = JSON.stringify(effect);
      if (!sideEffectKeys.has(key)) {
        sideEffects.push(effect);
        sideEffectKeys.add(key);
      }
    }
    const serializeReplacement = (value: unknown | undefined, current: string | null): string | null => {
      if (value === undefined) return current;
      return value === null ? null : JSON.stringify(value);
    };
    const toolCallIds = (db.prepare(
      `SELECT tool_call_id FROM tool_calls
        WHERE job_id = ? AND attempt_id = ? AND generation = ?
        ORDER BY created_at, tool_call_id`,
    ).all(command.jobId, command.attemptId, command.generation) as Array<{ tool_call_id: string }>)
      .map((row) => row.tool_call_id);
    const evidenceRecord = command.evidence && typeof command.evidence === 'object' && !Array.isArray(command.evidence)
      ? { ...(command.evidence as Record<string, unknown>) }
      : { value: command.evidence };
    const linkedEvidence = {
      ...evidenceRecord,
      durableExecution: {
        jobId: command.jobId,
        attemptId: command.attemptId,
        generation: command.generation,
        toolCallIds,
      },
    };
    const nextVersion = job.state_version + 1;
    const now = command.now ?? Date.now();
    const changed = db.prepare(
      `UPDATE tasks
          SET status = ?, state_version = ?, evidence = ?,
              files_touched = ?, side_effects = ?,
              failure_state = ?, permissions = ?, constraints = ?,
              terminal_at = ?, terminal_outcome = ?, finish_reason = ?,
              active_attempt_id = NULL,
              updated_at = ?
        WHERE id = ? AND state_version = ? AND active_attempt_id = ?`,
    ).run(
      command.status,
      nextVersion,
      JSON.stringify(linkedEvidence),
      JSON.stringify(files),
      JSON.stringify(sideEffects),
      serializeReplacement(command.jobCard?.failureState, stored.failure_state),
      serializeReplacement(command.jobCard?.permissions, stored.permissions),
      serializeReplacement(command.jobCard?.constraints, stored.constraints),
      now,
      command.outcome,
      command.finishReason,
      now,
      command.jobId,
      command.expectedStateVersion,
      command.attemptId,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'stale_fence' };
    appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: command.status === 'cancelled' ? 'job.cancelled' : 'job.finalized',
      payload: { status: command.status, outcome: command.outcome, finishReason: command.finishReason },
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { applied: true, stateVersion: nextVersion };
  }).immediate;

  const cancelJobTx = db.transaction((command: Parameters<JobEngine['cancelJob']>[0]): TransitionResult => {
    if (existingEvent(command.jobId, command.eventIdempotencyKey)) {
      return { applied: false, duplicate: true };
    }
    const job = getJobRow(command.jobId);
    if (!job) return { applied: false, conflict: 'not_found' };
    if (JOB_TERMINAL.has(job.status)) {
      return { applied: false, conflict: 'terminal_state', stateVersion: job.state_version };
    }
    const attempt = job.active_attempt_id ? getAttemptRow(job.active_attempt_id) : undefined;
    if (!attempt) return { applied: false, conflict: 'not_found' };
    const now = command.now ?? Date.now();
    if (!ATTEMPT_TERMINAL.has(attempt.status) && attempt.fence_token) {
      const codingSession = coding.getForChildJob(job.id);
      if (codingSession
        && codingSession.childAttemptId === attempt.attempt_id
        && codingSession.childGeneration === attempt.generation) {
        coding.requestCancellation({
          childJobId: job.id,
          childAttemptId: attempt.attempt_id,
          childGeneration: attempt.generation,
          childFenceToken: attempt.fence_token,
          codingSessionId: codingSession.codingSessionId,
          reason: command.reason,
          producer: command.producer,
          idempotencyKey: `job-cancel:${command.eventIdempotencyKey}`,
          now,
        });
      }
      worker.requestWorkerGroupInterruptionForParent({
        parentJobId: job.id,
        parentAttemptId: attempt.attempt_id,
        parentGeneration: attempt.generation,
        parentFenceToken: attempt.fence_token,
        kind: 'cancellation',
        reason: command.reason,
        producer: command.producer,
        idempotencyKey: `worker-groups:${command.eventIdempotencyKey}`,
        now,
      });
      workerProviderCalls.recordInterruptionForAttempt({
        childJobId: job.id,
        childAttemptId: attempt.attempt_id,
        childGeneration: attempt.generation,
        childFenceToken: attempt.fence_token,
        kind: 'cancellation',
        reason: command.reason,
        idempotencyKey: `worker-cancel:${command.eventIdempotencyKey}`,
        now,
      });
    }
    if (!ATTEMPT_TERMINAL.has(attempt.status)) {
      const attemptChanged = db.prepare(
        `UPDATE runs
            SET status = 'cancelled', state_version = state_version + 1,
                finish_reason = ?, completed_at = ?, ended_at = ?,
                lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL,
                lease_heartbeat_at = NULL
          WHERE attempt_id = ? AND state_version = ? AND generation = ?`,
      ).run(command.reason, now, now, attempt.attempt_id, attempt.state_version, attempt.generation);
      if (attemptChanged.changes !== 1) return { applied: false, conflict: 'state_version' };
      appendEvent({
        jobId: job.id,
        runId: attempt.id,
        attemptId: attempt.attempt_id,
        generation: attempt.generation,
        type: 'attempt.cancelled',
        payload: { reason: command.reason },
        producer: command.producer,
        idempotencyKey: `${command.eventIdempotencyKey}:attempt`,
      });
    }
    const nextVersion = job.state_version + 1;
    const jobChanged = db.prepare(
      `UPDATE tasks
          SET status = 'cancelled', state_version = ?, active_attempt_id = NULL,
              terminal_at = ?, terminal_outcome = 'cancelled', finish_reason = ?,
              updated_at = ?
        WHERE id = ? AND state_version = ? AND active_attempt_id = ?`,
    ).run(nextVersion, now, command.reason, now, job.id, job.state_version, attempt.attempt_id);
    if (jobChanged.changes !== 1) return { applied: false, conflict: 'state_version' };
    appendEvent({
      jobId: job.id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: 'job.cancelled',
      payload: { reason: command.reason },
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { applied: true, stateVersion: nextVersion };
  }).immediate;

  const pauseJobTx = db.transaction((command: Parameters<JobEngine['pauseJob']>[0]): TransitionResult => {
    if (existingEvent(command.jobId, command.eventIdempotencyKey)) {
      return { applied: false, duplicate: true };
    }
    const job = getJobRow(command.jobId);
    if (!job) return { applied: false, conflict: 'not_found' };
    if (JOB_TERMINAL.has(job.status)) return { applied: false, conflict: 'terminal_state' };
    if (job.status === 'paused') return { applied: false, duplicate: true, stateVersion: job.state_version };
    const attempt = job.active_attempt_id ? getAttemptRow(job.active_attempt_id) : undefined;
    if (!attempt || ATTEMPT_TERMINAL.has(attempt.status)) return { applied: false, conflict: 'not_found' };
    const now = command.now ?? Date.now();
    const attemptVersion = attempt.state_version + 1;
    const attemptChanged = db.prepare(
      `UPDATE runs
          SET status = 'waiting', state_version = ?, finish_reason = ?,
              lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL,
              lease_heartbeat_at = NULL, fence_token = NULL
        WHERE attempt_id = ? AND state_version = ? AND generation = ?`,
    ).run(attemptVersion, command.reason, attempt.attempt_id, attempt.state_version, attempt.generation);
    if (attemptChanged.changes !== 1) return { applied: false, conflict: 'state_version' };
    appendEvent({
      jobId: job.id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: 'attempt.paused',
      payload: { reason: command.reason },
      producer: command.producer,
      idempotencyKey: `${command.eventIdempotencyKey}:attempt`,
    });
    const nextVersion = job.state_version + 1;
    const jobChanged = db.prepare(
      `UPDATE tasks SET status = 'paused', state_version = ?, finish_reason = ?, updated_at = ?
        WHERE id = ? AND state_version = ? AND active_attempt_id = ?`,
    ).run(nextVersion, command.reason, now, job.id, job.state_version, attempt.attempt_id);
    if (jobChanged.changes !== 1) return { applied: false, conflict: 'state_version' };
    appendEvent({
      jobId: job.id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: 'job.paused',
      payload: { reason: command.reason },
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { applied: true, stateVersion: nextVersion };
  }).immediate;

  const resumeJobTx = db.transaction((command: Parameters<JobEngine['resumeJob']>[0]) => {
    const job = getJobRow(command.jobId);
    if (!job) throw new Error('Resume Job not found');
    if (JOB_TERMINAL.has(job.status)) throw new Error('Cannot resume a terminal Job');
    if (job.status !== 'paused') throw new Error('Resume requires a paused Job');
    const previous = job.active_attempt_id ? getAttemptRow(job.active_attempt_id) : undefined;
    if (!previous) throw new Error('Paused Job has no active Attempt');
    const now = command.now ?? Date.now();
    const previousChanged = db.prepare(
      `UPDATE runs
          SET status = 'cancelled', state_version = state_version + 1,
              finish_reason = 'superseded by resume', completed_at = ?, ended_at = ?
        WHERE attempt_id = ? AND generation = ? AND status = 'waiting'`,
    ).run(now, now, previous.attempt_id, previous.generation);
    if (previousChanged.changes !== 1) throw new Error('Paused Attempt changed concurrently');
    appendEvent({
      jobId: job.id,
      runId: previous.id,
      attemptId: previous.attempt_id,
      generation: previous.generation,
      type: 'attempt.cancelled',
      payload: { reason: 'superseded by resume' },
      producer: command.producer,
      idempotencyKey: `${command.eventIdempotencyKey}:previous`,
    });
    const max = db.prepare(
      'SELECT COALESCE(MAX(attempt_number), 0) AS attempt_number, COALESCE(MAX(generation), 0) AS generation FROM runs WHERE task_id = ?',
    ).get(job.id) as { attempt_number: number; generation: number };
    const attemptNumber = max.attempt_number + 1;
    const generation = max.generation + 1;
    const attemptId = randomId('attempt');
    const inserted = db.prepare(
      `INSERT INTO runs (
         session_id, instance_id, status, started_at, resume_pending,
         task_id, attempt_id, attempt_number, generation, state_version,
         recovery_of_attempt_id, trigger_reason
       ) VALUES (?, ?, 'queued', ?, 0, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      previous.session_id,
      command.instanceId,
      now,
      job.id,
      attemptId,
      attemptNumber,
      generation,
      previous.attempt_id,
      command.triggerReason,
    );
    const jobChanged = db.prepare(
      `UPDATE tasks
          SET status = 'queued', state_version = state_version + 1,
              active_attempt_id = ?, finish_reason = NULL, updated_at = ?
        WHERE id = ? AND state_version = ? AND status = 'paused'`,
    ).run(attemptId, now, job.id, job.state_version);
    if (jobChanged.changes !== 1) throw new Error('Paused Job changed concurrently');
    const runId = Number(inserted.lastInsertRowid);
    appendEvent({
      jobId: job.id,
      runId,
      attemptId,
      generation,
      type: 'job.resumed',
      payload: { previousAttemptId: previous.attempt_id },
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    appendEvent({
      jobId: job.id,
      runId,
      attemptId,
      generation,
      type: 'attempt.created',
      payload: { attemptNumber, recoveryOfAttemptId: previous.attempt_id, triggerReason: command.triggerReason },
      producer: command.producer,
      idempotencyKey: `${command.eventIdempotencyKey}:attempt`,
    });
    return { attemptId, runId, attemptNumber, generation };
  }).immediate;

  const claimAttemptTx = db.transaction((command: Parameters<JobEngine['claimAttempt']>[0]): LeaseResult => {
    const attempt = getAttemptRow(command.attemptId);
    if (!attempt || !attempt.task_id) return { acquired: false, applied: false, conflict: 'not_found' };
    if (ATTEMPT_TERMINAL.has(attempt.status)) {
      return { acquired: false, applied: false, conflict: 'terminal_state', stateVersion: attempt.state_version };
    }
    const now = command.now ?? Date.now();
    if (attempt.lease_id && attempt.lease_expires_at !== null && attempt.lease_expires_at > now) {
      return { acquired: false, applied: false, conflict: 'lease_held', stateVersion: attempt.state_version };
    }
    if (attempt.lease_id) {
      return { acquired: false, applied: false, conflict: 'lease_expired', stateVersion: attempt.state_version };
    }
    const generation = attempt.generation;
    const leaseId = randomId('lease');
    const fenceToken = randomId('fence');
    const nextVersion = attempt.state_version + 1;
    const changed = db.prepare(
      `UPDATE runs
          SET status = 'leased', generation = ?, state_version = ?,
              lease_id = ?, lease_owner = ?, lease_expires_at = ?,
              lease_heartbeat_at = ?, fence_token = ?
        WHERE attempt_id = ? AND state_version = ?
          AND lease_id IS NULL`,
    ).run(
      generation,
      nextVersion,
      leaseId,
      command.ownerId,
      now + Math.max(1, command.ttlMs),
      now,
      fenceToken,
      command.attemptId,
      attempt.state_version,
    );
    if (changed.changes !== 1) return { acquired: false, applied: false, conflict: 'lease_held' };
    appendEvent({
      jobId: attempt.task_id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation,
      type: 'attempt.leased',
      payload: { ownerId: command.ownerId, expiresAt: now + Math.max(1, command.ttlMs) },
      producer: command.ownerId,
      idempotencyKey: `lease-claimed:${leaseId}`,
    });
    return {
      acquired: true,
      applied: true,
      leaseId,
      fenceToken,
      generation,
      stateVersion: nextVersion,
    };
  }).immediate;

  const detachAttemptForHostTx = db.transaction((
    command: Parameters<JobEngine['detachAttemptForHost']>[0],
  ): TransitionResult => {
    if (existingEvent(command.jobId, command.eventIdempotencyKey)) {
      return { applied: false, duplicate: true };
    }
    const job = getJobRow(command.jobId);
    const attempt = getAttemptRow(command.attemptId);
    const now = command.now ?? Date.now();
    if (!job || !attempt || attempt.task_id !== command.jobId || job.active_attempt_id !== command.attemptId) {
      return { applied: false, conflict: 'not_found' };
    }
    if (JOB_TERMINAL.has(job.status) || ATTEMPT_TERMINAL.has(attempt.status)) {
      return { applied: false, conflict: 'terminal_state', stateVersion: attempt.state_version };
    }
    if (
      attempt.generation !== command.generation
      || attempt.fence_token !== command.fenceToken
      || attempt.lease_owner !== command.ownerId
      || attempt.lease_expires_at === null
      || attempt.lease_expires_at <= now
    ) {
      return { applied: false, conflict: 'stale_fence', stateVersion: attempt.state_version };
    }
    const attemptVersion = attempt.state_version + 1;
    const attemptChanged = db.prepare(
      `UPDATE runs
          SET status = 'waiting', state_version = ?, finish_reason = ?,
              lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL,
              lease_heartbeat_at = NULL
        WHERE attempt_id = ? AND state_version = ? AND generation = ?
          AND fence_token = ? AND lease_owner = ?`,
    ).run(
      attemptVersion,
      command.reason,
      command.attemptId,
      attempt.state_version,
      command.generation,
      command.fenceToken,
      command.ownerId,
    );
    if (attemptChanged.changes !== 1) return { applied: false, conflict: 'state_version' };
    appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'attempt.host_detached',
      payload: { reason: command.reason },
      producer: command.producer,
      idempotencyKey: `${command.eventIdempotencyKey}:attempt`,
    });
    const jobVersion = job.state_version + 1;
    const jobChanged = db.prepare(
      `UPDATE tasks SET status = 'waiting', state_version = ?, finish_reason = ?, updated_at = ?
        WHERE id = ? AND state_version = ? AND active_attempt_id = ?`,
    ).run(jobVersion, command.reason, now, command.jobId, job.state_version, command.attemptId);
    if (jobChanged.changes !== 1) return { applied: false, conflict: 'state_version' };
    appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'job.waiting',
      payload: { reason: command.reason, hostDetached: true },
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { applied: true, stateVersion: attemptVersion };
  }).immediate;

  const reattachAttemptTx = db.transaction((
    command: Parameters<JobEngine['reattachAttempt']>[0],
  ): LeaseResult => {
    const job = getJobRow(command.jobId);
    const attempt = getAttemptRow(command.attemptId);
    if (!job || !attempt || attempt.task_id !== command.jobId || job.active_attempt_id !== command.attemptId) {
      return { acquired: false, applied: false, conflict: 'not_found' };
    }
    if (
      job.status !== 'waiting'
      || attempt.status !== 'waiting'
      || attempt.generation !== command.generation
      || attempt.fence_token !== command.fenceToken
      || attempt.lease_id !== null
      || attempt.lease_owner !== null
    ) {
      return { acquired: false, applied: false, conflict: 'stale_fence', stateVersion: attempt.state_version };
    }
    const now = command.now ?? Date.now();
    const leaseId = randomId('lease');
    const nextVersion = attempt.state_version + 1;
    const changed = db.prepare(
      `UPDATE runs
          SET status = 'leased', state_version = ?, lease_id = ?, lease_owner = ?,
              lease_expires_at = ?, lease_heartbeat_at = ?
        WHERE attempt_id = ? AND state_version = ? AND generation = ?
          AND fence_token = ? AND lease_id IS NULL AND lease_owner IS NULL`,
    ).run(
      nextVersion,
      leaseId,
      command.ownerId,
      now + Math.max(1, command.ttlMs),
      now,
      command.attemptId,
      attempt.state_version,
      command.generation,
      command.fenceToken,
    );
    if (changed.changes !== 1) return { acquired: false, applied: false, conflict: 'lease_held' };
    appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'attempt.reattached',
      payload: { ownerId: command.ownerId, expiresAt: now + Math.max(1, command.ttlMs) },
      producer: command.ownerId,
      idempotencyKey: `lease-reattached:${leaseId}`,
    });
    return {
      acquired: true,
      applied: true,
      leaseId,
      fenceToken: command.fenceToken,
      generation: command.generation,
      stateVersion: nextVersion,
    };
  }).immediate;

  const renewAttemptTx = db.transaction((command: Parameters<JobEngine['renewAttemptLease']>[0]): TransitionResult => {
    const attempt = getAttemptRow(command.attemptId);
    if (!attempt || !attempt.task_id) return { applied: false, conflict: 'not_found' };
    const now = command.now ?? Date.now();
    if (
      attempt.generation !== command.generation
      || attempt.fence_token !== command.fenceToken
      || attempt.lease_owner !== command.ownerId
    ) return { applied: false, conflict: 'stale_fence', stateVersion: attempt.state_version };
    if (attempt.lease_expires_at !== null && attempt.lease_expires_at <= now) {
      return { applied: false, conflict: 'lease_expired', stateVersion: attempt.state_version };
    }
    const nextVersion = attempt.state_version + 1;
    const changed = db.prepare(
      `UPDATE runs
          SET lease_expires_at = ?, lease_heartbeat_at = ?, state_version = ?
        WHERE attempt_id = ? AND generation = ? AND fence_token = ?
          AND lease_owner = ? AND state_version = ? AND lease_expires_at > ?`,
    ).run(
      now + Math.max(1, command.ttlMs),
      now,
      nextVersion,
      command.attemptId,
      command.generation,
      command.fenceToken,
      command.ownerId,
      attempt.state_version,
      now,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'stale_fence' };
    appendEvent({
      jobId: attempt.task_id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: 'attempt.lease_renewed',
      payload: { expiresAt: now + Math.max(1, command.ttlMs) },
      producer: command.ownerId,
      idempotencyKey: `lease-renewed:${attempt.lease_id}:${nextVersion}`,
    });
    return { applied: true, stateVersion: nextVersion };
  }).immediate;

  const recoveryTx = db.transaction((command: Parameters<JobEngine['createRecoveryAttempt']>[0]) => {
    const job = getJobRow(command.jobId);
    const previous = getAttemptRow(command.recoveryOfAttemptId);
    if (!job || !previous || previous.task_id !== command.jobId) {
      throw new Error('Recovery Job or Attempt not found');
    }
    if (!ATTEMPT_TERMINAL.has(previous.status)) {
      throw new Error('Recovery requires a terminal Attempt');
    }
    const max = db.prepare(
      'SELECT COALESCE(MAX(attempt_number), 0) AS attempt_number, COALESCE(MAX(generation), 0) AS generation FROM runs WHERE task_id = ?',
    ).get(command.jobId) as { attempt_number: number; generation: number };
    const attemptNumber = max.attempt_number + 1;
    const generation = max.generation + 1;
    const attemptId = randomId('attempt');
    const now = Date.now();
    const inserted = db.prepare(
      `INSERT INTO runs (
         session_id, instance_id, status, started_at, resume_pending,
         task_id, attempt_id, attempt_number, generation, state_version,
         recovery_of_attempt_id, trigger_reason
       ) VALUES (?, ?, 'queued', ?, 0, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      previous.session_id,
      command.instanceId,
      now,
      command.jobId,
      attemptId,
      attemptNumber,
      generation,
      command.recoveryOfAttemptId,
      command.triggerReason,
    );
    const jobChanged = db.prepare(
      `UPDATE tasks
          SET status = 'recovering', state_version = state_version + 1,
              active_attempt_id = ?, recovery_state = 'recovering',
              terminal_at = NULL, terminal_outcome = NULL, finish_reason = NULL,
              updated_at = ?
        WHERE id = ? AND state_version = ?`,
    ).run(attemptId, now, command.jobId, job.state_version);
    if (jobChanged.changes !== 1) throw new Error('Recovery Job changed concurrently');
    const runId = Number(inserted.lastInsertRowid);
    appendEvent({
      jobId: command.jobId,
      runId,
      attemptId,
      generation,
      type: 'job.recovering',
      payload: { recoveryOfAttemptId: command.recoveryOfAttemptId, triggerReason: command.triggerReason },
      producer: command.producer,
      idempotencyKey: `job-recovering:${attemptId}`,
    });
    appendEvent({
      jobId: command.jobId,
      runId,
      attemptId,
      generation,
      type: 'attempt.created',
      payload: { attemptNumber, recoveryOfAttemptId: command.recoveryOfAttemptId, triggerReason: command.triggerReason },
      producer: command.producer,
      idempotencyKey: command.eventIdempotencyKey,
    });
    return { attemptId, runId, attemptNumber, generation };
  }).immediate;

  const prepareToolCallTx = db.transaction((command: Parameters<JobEngine['prepareToolCall']>[0]): TransitionResult => {
    const attempt = activeFence(command.attemptId, command.generation, command.fenceToken, command.now);
    if (!attempt || attempt.task_id !== command.jobId) {
      return { applied: false, conflict: 'stale_fence' };
    }
    const existing = getToolCallRow(command.toolCallId);
    if (existing) {
      const sameIdentity = existing.job_id === command.jobId
        && existing.attempt_id === command.attemptId
        && existing.generation === command.generation
        && existing.tool_name === command.toolName
        && existing.normalized_args_digest === command.normalizedArgsDigest;
      const effect = existing.side_effect_id
        ? db.prepare('SELECT effect_state FROM side_effect_ledger WHERE key = ?')
          .get(existing.side_effect_id) as { effect_state: string } | undefined
        : undefined;
      return sameIdentity
        ? {
            applied: false,
            duplicate: true,
            effectId: existing.side_effect_id ?? undefined,
            existingToolCallId: existing.tool_call_id,
            existingToolCallState: existing.state,
            ...(effect ? { existingEffectState: effect.effect_state } : {}),
          }
        : { applied: false, conflict: 'illegal_transition' };
    }

    if (command.mutates && !command.effect) {
      return { applied: false, conflict: 'illegal_transition' };
    }
    let retryEffectId: string | null = null;
    if (command.effect?.idempotencyKey) {
      const prior = db.prepare(
        `SELECT key, tool_call_id, args_hash, effect_kind, effect_classification,
                effect_state, retry_safety, idempotency_supported,
                reconciliation_outcome, reconciliation_required
           FROM side_effect_ledger
          WHERE job_id = ? AND idempotency_key = ?`,
      ).get(command.jobId, command.effect.idempotencyKey) as {
        key: string; tool_call_id: string; args_hash: string; effect_kind: string;
        effect_classification: string; effect_state: string; retry_safety: string;
        idempotency_supported: number; reconciliation_outcome: string | null;
        reconciliation_required: number;
      } | undefined;
      if (prior) {
        const retryable = prior.args_hash === command.normalizedArgsDigest
          && prior.effect_kind === command.effect.kind
          && prior.effect_classification === command.effect.classification
          && prior.effect_state === 'not_occurred'
          && prior.reconciliation_outcome === 'did_not_occur'
          && prior.reconciliation_required === 0
          && prior.idempotency_supported === 1
          && ['same_idempotency_key', 'reconcile_before_retry'].includes(prior.retry_safety);
        if (!retryable) {
          return {
            applied: false,
            duplicate: true,
            effectId: prior.key,
            existingToolCallId: prior.tool_call_id,
          };
        }
        retryEffectId = prior.key;
      }
    }

    const now = command.now ?? Date.now();
    const sideEffectId = command.mutates ? retryEffectId ?? `side_effect:${command.toolCallId}` : null;
    db.prepare(
      `INSERT INTO tool_calls (
         tool_call_id, job_id, attempt_id, generation, model_call_id,
         tool_name, normalized_args_digest, risk_tier, mutates, state,
         side_effect_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?)`,
    ).run(
      command.toolCallId,
      command.jobId,
      command.attemptId,
      command.generation,
      command.modelCallId ?? null,
      command.toolName,
      command.normalizedArgsDigest,
      command.riskTier,
      command.mutates ? 1 : 0,
      sideEffectId,
      now,
      now,
    );
    if (sideEffectId) {
      const effect = command.effect!;
      if (retryEffectId) {
        db.prepare(
          `UPDATE side_effect_ledger
              SET attempt_id = ?, generation = ?, tool_call_id = ?, effect_state = 'requested',
                  status = 'requested', approval_state = ?, approval_id = NULL, action_digest = NULL,
                  reconciliation_required = 0, reconciliation_data_json = ?, attempted_at = ?, updated_at = ?
            WHERE key = ? AND effect_state = 'not_occurred' AND reconciliation_outcome = 'did_not_occur'`,
        ).run(
          command.attemptId, command.generation, command.toolCallId, effect.approvalState,
          effect.reconciliationData ? JSON.stringify(effect.reconciliationData) : null,
          now, now, retryEffectId,
        );
      } else {
        const ordinal = db.prepare(
          'SELECT COUNT(*) + 1 AS ordinal FROM side_effect_ledger WHERE job_id = ?',
        ).get(command.jobId) as { ordinal: number };
        db.prepare(
        `INSERT INTO side_effect_ledger (
           key, task_id, step, tool, args_hash, status, attempted_at,
           job_id, attempt_id, generation, tool_call_id, effect_state,
           effect_classification, effect_kind, target, retry_safety,
           idempotency_key, idempotency_supported, reconciliation_supported,
           verification_supported, approval_requirement, approval_state,
           sensitive_fields_json, redaction_rules_json, reconciliation_data_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, 'requested',
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` ,
      ).run(
        sideEffectId,
        command.jobId,
        ordinal.ordinal,
        command.toolName,
        command.normalizedArgsDigest,
        now,
        command.jobId,
        command.attemptId,
        command.generation,
        command.toolCallId,
        effect.classification,
        effect.kind,
        effect.target,
        effect.retrySafety,
        effect.idempotencyKey,
        effect.idempotencySupported ? 1 : 0,
        effect.reconciliationSupported ? 1 : 0,
        effect.verificationSupported ? 1 : 0,
        effect.approvalRequirement,
        effect.approvalState,
        JSON.stringify(effect.sensitiveFields),
        JSON.stringify(effect.redactionRules),
        effect.reconciliationData ? JSON.stringify(effect.reconciliationData) : null,
        now,
      );
      }
    }
    appendEvent({
      jobId: command.jobId,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'tool_call.prepared',
      payload: {
        toolCallId: command.toolCallId,
        effectId: sideEffectId,
        toolName: command.toolName,
        mutates: command.mutates,
        effectKind: command.effect?.kind ?? null,
        effectClassification: command.effect?.classification ?? 'read_only',
      },
      producer: command.producer,
      idempotencyKey: `tool-call-prepared:${command.toolCallId}`,
    });
    if (sideEffectId) {
      appendEvent({
        jobId: command.jobId,
        runId: attempt.id,
        attemptId: command.attemptId,
        generation: command.generation,
        type: retryEffectId ? 'effect.retry_scheduled' : 'effect.requested',
        payload: {
          toolCallId: command.toolCallId,
          effectId: sideEffectId,
          effectKind: command.effect!.kind,
          effectClassification: command.effect!.classification,
        },
        producer: command.producer,
        idempotencyKey: `${retryEffectId ? 'effect-retry' : 'effect-requested'}:${command.toolCallId}`,
      });
    }
    return { applied: true, effectId: sideEffectId ?? undefined };
  }).immediate;

  const resolveToolCallApprovalTx = db.transaction((
    command: Parameters<JobEngine['resolveToolCallApproval']>[0],
  ): TransitionResult => {
    const attempt = activeFence(command.attemptId, command.generation, command.fenceToken, command.now);
    const toolCall = getToolCallRow(command.toolCallId);
    if (!attempt || !toolCall || toolCall.attempt_id !== command.attemptId || toolCall.generation !== command.generation) {
      return { applied: false, conflict: 'stale_fence' };
    }
    if (!toolCall.side_effect_id) return { applied: false, conflict: 'illegal_transition' };
    const row = db.prepare(
      'SELECT approval_state FROM side_effect_ledger WHERE key = ?',
    ).get(toolCall.side_effect_id) as { approval_state: string } | undefined;
    if (!row) return { applied: false, conflict: 'not_found' };
    if (row.approval_state === command.state) return { applied: false, duplicate: true, effectId: toolCall.side_effect_id };
    if (command.state === 'denied' && toolCall.state !== 'prepared') {
      return { applied: false, conflict: 'illegal_transition' };
    }
    if (
      ['approved', 'denied', 'interrupted', 'timed_out', 'blocked'].includes(row.approval_state)
      && !(row.approval_state === 'approved' && command.state === 'blocked')
    ) {
      return { applied: false, conflict: 'terminal_state' };
    }
    const now = command.now ?? Date.now();
    const changed = db.prepare(
      `UPDATE side_effect_ledger
          SET approval_state = ?, approval_id = ?, action_digest = ?,
              effect_state = CASE WHEN ? = 'approved' THEN 'approved' ELSE effect_state END,
              updated_at = ?
        WHERE key = ? AND attempt_id = ? AND generation = ?
          AND approval_state IN ('not_required','pending')`,
    ).run(
      command.state,
      command.approvalId ?? null,
      command.actionDigest ?? null,
      command.state,
      now,
      toolCall.side_effect_id,
      command.attemptId,
      command.generation,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'illegal_transition' };
    if (command.state === 'denied') {
      // A denied, never-started operation is known not to have occurred. Settle
      // the Effect and its source-bound claim in this same fenced transaction.
      const reconciled = recordEffectReconciliationTx({
        effectId: toolCall.side_effect_id, expectedJobStateVersion: getJobRow(toolCall.job_id)!.state_version,
        outcome: 'did_not_occur', confidence: 'high',
        evidence: { approvalId: command.approvalId ?? null, toolCallId: command.toolCallId, executionStarted: false },
        retryRecommendation: 'do_not_retry', humanResolutionRequired: false,
        producer: command.producer, idempotencyKey: `approval-denied:${command.toolCallId}`, now,
      });
      if (!reconciled.applied && !reconciled.duplicate) throw new Error('Denied Effect reconciliation failed');
      db.prepare("UPDATE tool_calls SET state='failed',ended_at=?,updated_at=? WHERE tool_call_id=? AND state='prepared'")
        .run(now, now, command.toolCallId);
      const evidence = proof.recordEvidence({
        jobId: toolCall.job_id, attemptId: command.attemptId, generation: command.generation,
        fenceToken: command.fenceToken, effectId: toolCall.side_effect_id,
        source: 'effect.approval_denied', producer: command.producer, observedAt: now,
        coverage: 'full', verificationResult: 'failed',
        payload: { toolCallId: command.toolCallId, approvalId: command.approvalId ?? null, executed: false, reason: 'approval_denied' },
      });
      changes.settleDeniedEffect({
        jobId: toolCall.job_id, attemptId: command.attemptId, generation: command.generation,
        fenceToken: command.fenceToken, toolCallId: command.toolCallId,
        effectId: toolCall.side_effect_id, evidenceId: evidence.evidenceId,
      });
    }
    appendEvent({
      jobId: toolCall.job_id,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: `effect.approval.${command.state}`,
      payload: {
        toolCallId: command.toolCallId,
        effectId: toolCall.side_effect_id,
        approvalId: command.approvalId ?? null,
        actionDigest: command.actionDigest ?? null,
      },
      producer: command.producer,
      idempotencyKey: `effect-approval:${command.toolCallId}:${command.state}`,
    });
    return { applied: true, effectId: toolCall.side_effect_id };
  }).immediate;

  const startToolCallTx = db.transaction((command: Parameters<JobEngine['startToolCall']>[0]): TransitionResult => {
    const attempt = activeFence(command.attemptId, command.generation, command.fenceToken, command.now);
    const toolCall = getToolCallRow(command.toolCallId);
    if (!attempt || !toolCall || toolCall.attempt_id !== command.attemptId || toolCall.generation !== command.generation) {
      return { applied: false, conflict: 'stale_fence' };
    }
    if (toolCall.state === 'started') return { applied: false, duplicate: true };
    if (toolCall.state !== 'prepared') return { applied: false, conflict: 'illegal_transition' };
    if (toolCall.side_effect_id) {
      const effect = db.prepare(
        'SELECT approval_state FROM side_effect_ledger WHERE key = ?',
      ).get(toolCall.side_effect_id) as { approval_state: string } | undefined;
      if (!effect || !['approved', 'not_required'].includes(effect.approval_state)) {
        return { applied: false, conflict: 'illegal_transition' };
      }
    }
    const now = Date.now();
    const changed = db.prepare(
      `UPDATE tool_calls SET state = 'started', started_at = ?, updated_at = ?
        WHERE tool_call_id = ? AND state = 'prepared' AND generation = ?`,
    ).run(now, now, command.toolCallId, command.generation);
    if (changed.changes !== 1) return { applied: false, conflict: 'illegal_transition' };
    if (toolCall.side_effect_id) {
      db.prepare(
        `UPDATE side_effect_ledger SET effect_state = 'started', status = 'attempting', updated_at = ?
          WHERE key = ? AND attempt_id = ? AND generation = ? AND effect_state IN ('requested','approved')`,
      ).run(now, toolCall.side_effect_id, command.attemptId, command.generation);
    }
    appendEvent({
      jobId: toolCall.job_id,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'tool_call.started',
      payload: { toolCallId: command.toolCallId },
      producer: command.producer,
      idempotencyKey: `tool-call-started:${command.toolCallId}`,
    });
    if (toolCall.side_effect_id) {
      appendEvent({
        jobId: toolCall.job_id,
        runId: attempt.id,
        attemptId: command.attemptId,
        generation: command.generation,
        type: 'effect.started',
        payload: { toolCallId: command.toolCallId, effectId: toolCall.side_effect_id },
        producer: command.producer,
        idempotencyKey: `effect-started:${command.toolCallId}`,
      });
    }
    return { applied: true };
  }).immediate;

  const completeToolCallTx = db.transaction((command: Parameters<JobEngine['completeToolCall']>[0]): TransitionResult => {
    const attempt = activeFence(command.attemptId, command.generation, command.fenceToken, command.now);
    const toolCall = getToolCallRow(command.toolCallId);
    if (!attempt || !toolCall || toolCall.attempt_id !== command.attemptId || toolCall.generation !== command.generation) {
      return { applied: false, conflict: 'stale_fence' };
    }
    if (['completed', 'failed', 'cancelled', 'unknown'].includes(toolCall.state)) {
      return toolCall.state === command.state
        ? { applied: false, duplicate: true }
        : { applied: false, conflict: 'terminal_state' };
    }
    if (toolCall.state !== 'started') return { applied: false, conflict: 'illegal_transition' };
    const now = Date.now();
    const changed = db.prepare(
      `UPDATE tool_calls
          SET state = ?, ended_at = ?, result_ref = ?, verification_ref = ?, updated_at = ?
        WHERE tool_call_id = ? AND state = 'started' AND generation = ?`,
    ).run(
      command.state,
      now,
      command.resultRef ?? null,
      command.verificationRef ?? null,
      now,
      command.toolCallId,
      command.generation,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'illegal_transition' };
    if (toolCall.side_effect_id) {
      const sideEffectState = command.sideEffectState ?? (command.state === 'completed' ? 'committed' : 'unknown');
      db.prepare(
        `UPDATE side_effect_ledger
            SET effect_state = ?, status = ?, result_ref = ?, updated_at = ?,
                reconciliation_required = CASE WHEN ? = 'unknown' THEN 1 ELSE reconciliation_required END,
                confirmed_at = CASE WHEN ? = 'committed' THEN ? ELSE confirmed_at END
          WHERE key = ? AND attempt_id = ? AND generation = ? AND effect_state = 'started'`,
      ).run(
        sideEffectState,
        sideEffectState === 'committed' ? 'confirmed' : sideEffectState,
        command.resultRef ?? null,
        now,
        sideEffectState,
        sideEffectState,
        now,
        toolCall.side_effect_id,
        command.attemptId,
        command.generation,
      );
    }
    appendEvent({
      jobId: toolCall.job_id,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: `tool_call.${command.state}`,
      payload: { toolCallId: command.toolCallId, sideEffectState: command.sideEffectState ?? null },
      producer: command.producer,
      idempotencyKey: `tool-call-${command.state}:${command.toolCallId}`,
    });
    if (toolCall.side_effect_id) {
      const effectState = command.sideEffectState ?? (command.state === 'completed' ? 'committed' : 'unknown');
      appendEvent({
        jobId: toolCall.job_id,
        runId: attempt.id,
        attemptId: command.attemptId,
        generation: command.generation,
        type: 'effect.result_received',
        payload: {
          toolCallId: command.toolCallId,
          effectId: toolCall.side_effect_id,
          effectState,
          resultRef: command.resultRef ?? null,
        },
        producer: command.producer,
        idempotencyKey: `effect-result:${command.toolCallId}`,
      });
      appendEvent({
        jobId: toolCall.job_id,
        runId: attempt.id,
        attemptId: command.attemptId,
        generation: command.generation,
        type: effectState === 'unknown' ? 'effect.unknown'
          : effectState === 'committed' ? 'effect.succeeded' : 'effect.failed',
        payload: { toolCallId: command.toolCallId, effectId: toolCall.side_effect_id },
        producer: command.producer,
        idempotencyKey: `effect-terminal:${command.toolCallId}:${effectState}`,
      });
    }
    return { applied: true };
  }).immediate;

  const attachToolVerificationTx = db.transaction((
    command: Parameters<JobEngine['attachToolVerification']>[0],
  ): TransitionResult => {
    const attempt = activeFence(command.attemptId, command.generation, command.fenceToken, command.now);
    if (!attempt) return { applied: false, conflict: 'stale_fence' };
    const toolCall = getToolCallRow(command.toolCallId);
    if (!toolCall) return { applied: false, conflict: 'not_found' };
    if (toolCall.attempt_id !== command.attemptId || toolCall.generation !== command.generation) {
      return { applied: false, conflict: 'stale_fence' };
    }
    if (!['completed', 'failed', 'cancelled', 'unknown'].includes(toolCall.state)) {
      return { applied: false, conflict: 'illegal_transition' };
    }
    if (toolCall.verification_ref === command.verificationRef) return { applied: false, duplicate: true };
    if (toolCall.verification_ref) return { applied: false, conflict: 'terminal_state' };
    const now = command.now ?? Date.now();
    const changed = db.prepare(
      `UPDATE tool_calls SET verification_ref = ?, updated_at = ?
        WHERE tool_call_id = ? AND attempt_id = ? AND generation = ? AND verification_ref IS NULL`,
    ).run(
      command.verificationRef,
      now,
      command.toolCallId,
      command.attemptId,
      command.generation,
    );
    if (changed.changes !== 1) return { applied: false, conflict: 'stale_fence' };
    appendEvent({
      jobId: toolCall.job_id,
      runId: attempt.id,
      attemptId: command.attemptId,
      generation: command.generation,
      type: 'tool_call.verification_linked',
      payload: { toolCallId: command.toolCallId, verificationRef: command.verificationRef },
      producer: command.producer,
      idempotencyKey: `tool-call-verification:${command.toolCallId}`,
    });
    return { applied: true };
  }).immediate;

  const recordEffectReconciliationTx = db.transaction((
    command: Parameters<JobEngine['recordEffectReconciliation']>[0],
  ): TransitionResult => {
    const effect = db.prepare(
      `SELECT key, job_id, attempt_id, generation, effect_state
         FROM side_effect_ledger WHERE key = ?`,
    ).get(command.effectId) as {
      key: string; job_id: string; attempt_id: string; generation: number; effect_state: string;
    } | undefined;
    if (!effect) return { applied: false, conflict: 'not_found' };
    const job = getJobRow(effect.job_id);
    if (!job) return { applied: false, conflict: 'not_found' };
    const effectAttempt = getAttemptRow(effect.attempt_id);
    if (!effectAttempt) return { applied: false, conflict: 'not_found' };
    if (job.state_version !== command.expectedJobStateVersion) {
      return { applied: false, conflict: 'state_version', stateVersion: job.state_version };
    }
    const duplicate = db.prepare(
      'SELECT 1 FROM effect_reconciliations WHERE effect_id = ? AND idempotency_key = ?',
    ).get(effect.key, command.idempotencyKey);
    if (duplicate) return { applied: false, duplicate: true };

    const evidence = sanitizeReconciliationEvidence(command.evidence) as Record<string, unknown>;
    const now = command.now ?? Date.now();
    const reconciliationId = `reconciliation_${createHash('sha256')
      .update(`${effect.key}\0${command.idempotencyKey}`)
      .digest('hex')}`;
    db.prepare(
      `INSERT INTO effect_reconciliations (
         reconciliation_id, effect_id, job_id, attempt_id, generation,
         outcome, confidence, evidence_json, retry_recommendation,
         human_resolution_required, producer, idempotency_key, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reconciliationId, effect.key, effect.job_id, effect.attempt_id, effect.generation,
      command.outcome, command.confidence, JSON.stringify(evidence), command.retryRecommendation,
      command.humanResolutionRequired ? 1 : 0, command.producer, command.idempotencyKey, now,
    );
    const effectState = command.outcome === 'occurred' ? 'committed'
      : command.outcome === 'did_not_occur' ? 'not_occurred'
        : command.outcome === 'partially_occurred' ? 'partial' : 'unknown';
    db.prepare(
      `UPDATE side_effect_ledger
          SET effect_state = ?, status = ?, reconciliation_outcome = ?,
              reconciliation_required = ?, last_reconciled_at = ?, updated_at = ?,
              confirmed_at = CASE WHEN ? = 'committed' THEN ? ELSE confirmed_at END
        WHERE key = ?`,
    ).run(
      effectState,
      effectState === 'committed' ? 'confirmed' : effectState,
      command.outcome,
      command.humanResolutionRequired || command.outcome === 'unknown' || command.outcome === 'partially_occurred' ? 1 : 0,
      now, now, effectState, now, effect.key,
    );
    appendEvent({
      jobId: effect.job_id,
      runId: effectAttempt.id,
      attemptId: effect.attempt_id,
      generation: effect.generation,
      type: 'effect.reconciled',
      payload: {
        effectId: effect.key,
        reconciliationId,
        outcome: command.outcome,
        confidence: command.confidence,
        retryRecommendation: command.retryRecommendation,
        humanResolutionRequired: command.humanResolutionRequired,
      },
      producer: command.producer,
      idempotencyKey: `effect-reconciled:${effect.key}:${command.idempotencyKey}`,
    });
    return { applied: true, effectId: effect.key };
  }).immediate;

  const reconcileHistoricalDeniedActionsTx = db.transaction((command: {
    producer: string; now?: number;
  }): number => {
    const now = command.now ?? Date.now();
    const candidates = db.prepare(`SELECT t.id FROM tasks t JOIN runs r ON r.attempt_id=t.active_attempt_id
      JOIN automation_occurrences o ON o.job_id=t.id AND o.attempt_id=r.attempt_id
        AND o.occurrence_id=t.automation_occurrence_id AND o.automation_id=t.automation_id
      WHERE t.status='unknown' AND t.terminal_at IS NULL AND r.status='unknown' AND r.ended_at IS NOT NULL
        AND o.state='unknown'
      ORDER BY t.created_at,t.id LIMIT 100`).all() as Array<{ id: string }>;
    let settled = 0;
    for (const candidate of candidates) {
      const job = getJobRow(candidate.id)!;
      const attempt = getAttemptRow(job.active_attempt_id!)!;
      // A terminal Attempt alone does not prove an external operation stopped.
      // Limit this recovery to old local file-only occurrences with no child,
      // Worker, external session, live lease, or other unfinished operation.
      if (!attempt.fence_token || job.parent_task_id !== null
        || db.prepare('SELECT 1 FROM job_evidence WHERE job_id=? LIMIT 1').get(job.id)
        || db.prepare('SELECT 1 FROM runs WHERE task_id=? AND attempt_id<>? LIMIT 1').get(job.id, attempt.attempt_id)
        || db.prepare(`SELECT 1 FROM runs WHERE task_id=? AND
          (status NOT IN ('succeeded','completed','failed','cancelled','timed_out','crashed','unknown','interrupted')
          OR lease_id IS NOT NULL OR lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL) LIMIT 1`).get(job.id)
        || db.prepare('SELECT 1 FROM child_job_contracts WHERE child_job_id=? OR parent_job_id=? LIMIT 1').get(job.id, job.id)
        || db.prepare('SELECT 1 FROM worker_assignments WHERE child_job_id=? OR parent_job_id=? LIMIT 1').get(job.id, job.id)
        || db.prepare('SELECT 1 FROM external_coding_workspace_leases WHERE child_job_id=? LIMIT 1').get(job.id)
        || db.prepare(`SELECT 1 FROM tool_calls WHERE job_id=? AND
          (tool_name NOT IN ('file_read','file_write','file_patch','file_move','file_delete')
          OR (mutates=0 AND state NOT IN ('completed','failed','cancelled'))
          OR (mutates=1 AND (state<>'prepared' OR started_at IS NOT NULL OR ended_at IS NOT NULL))) LIMIT 1`).get(job.id)) continue;

      const denied = db.prepare(`SELECT e.key,tc.tool_call_id,a.approval_id,a.decided_at
        FROM side_effect_ledger e JOIN tool_calls tc ON tc.side_effect_id=e.key AND tc.tool_call_id=e.tool_call_id
        JOIN approvals a ON a.approval_id=e.approval_id AND a.effect_id=e.key AND a.tool_call_id=tc.tool_call_id
        WHERE e.job_id=? AND e.attempt_id=? AND e.generation=?
          AND tc.job_id=e.job_id AND tc.attempt_id=e.attempt_id AND tc.generation=e.generation AND tc.mutates=1
          AND a.job_id=e.job_id AND a.attempt_id=e.attempt_id AND a.generation=e.generation
          AND a.state='denied' AND a.decision='denied' AND a.decided_at IS NOT NULL
          AND a.executed_at IS NULL AND a.invalidated_at IS NULL
          AND a.action_digest=e.action_digest AND a.fence_token_digest=?
          AND e.approval_state='denied' AND e.effect_state='requested' AND e.confirmed_at IS NULL
          AND e.reconciliation_required=0`).all(job.id, attempt.attempt_id, attempt.generation,
            createHash('sha256').update(attempt.fence_token).digest('hex')) as Array<{
              key: string; tool_call_id: string; approval_id: string; decided_at: number;
            }>;
      const effects = db.prepare('SELECT COUNT(*) AS n FROM side_effect_ledger WHERE job_id=?').get(job.id) as { n: number };
      const mutations = db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE job_id=? AND mutates=1').get(job.id) as { n: number };
      if (denied.length === 0 || denied.length !== effects.n || denied.length !== mutations.n) continue;
      const required = denied.some((effect) => db.prepare(`SELECT 1 FROM repository_change_intents i
        JOIN job_claims c ON c.claim_id=i.claim_id AND c.job_id=i.job_id AND c.attempt_id=i.attempt_id AND c.generation=i.generation
        WHERE i.job_id=? AND i.attempt_id=? AND i.generation=? AND i.fence_token=?
          AND i.tool_call_id=? AND i.effect_id=? AND i.state='planned'
          AND c.required=1 AND c.state='unverified' LIMIT 1`)
        .get(job.id, attempt.attempt_id, attempt.generation, attempt.fence_token, effect.tool_call_id, effect.key));
      if (!required) continue;

      for (const effect of denied) {
        recordEffectReconciliationTx({ effectId: effect.key, expectedJobStateVersion: job.state_version,
          outcome: 'did_not_occur', confidence: 'high', retryRecommendation: 'do_not_retry', humanResolutionRequired: false,
          evidence: { basis: 'durable_denial_before_execution', approvalId: effect.approval_id,
            decidedAt: effect.decided_at, toolCallId: effect.tool_call_id, historicalEvidenceRecorded: false },
          producer: command.producer, idempotencyKey: `denied-recovery:${effect.key}`, now });
        db.prepare("UPDATE tool_calls SET state='failed',ended_at=?,updated_at=? WHERE tool_call_id=? AND state='prepared' AND started_at IS NULL")
          .run(now, now, effect.tool_call_id);
      }
      const stored = db.prepare('SELECT evidence FROM tasks WHERE id=?').get(job.id) as { evidence: string };
      const result = finalizeJobTx({ jobId: job.id, attemptId: attempt.attempt_id, generation: attempt.generation,
        fenceToken: attempt.fence_token, expectedStateVersion: job.state_version, status: 'failed', outcome: 'approval_denied',
        finishReason: 'required_action_denied', evidence: parseRecord(stored.evidence),
        producer: command.producer, eventIdempotencyKey: `denied-recovery:${attempt.attempt_id}`, now });
      if (!result.applied) throw new Error('Denied action recovery lost Job authority');
      // Preserve immutable Attempt events, claims and Proof. This is a new
      // recovery conclusion, not retroactively created execution Evidence.
      db.prepare(`UPDATE automation_occurrences SET state='failed',updated_at=?,terminal_at=COALESCE(terminal_at,?),
        detail_json=json_set(detail_json,'$.reason','Required action denied; historical Evidence was not recorded.')
        WHERE job_id=? AND attempt_id=? AND state='unknown'`).run(now, now, job.id, attempt.attempt_id);
      graph.settle(job.id, 'failed', command.producer, `denied-recovery-graph:${attempt.attempt_id}`, now);
      settled += 1;
    }
    return settled;
  }).immediate;

  const recoverExpiredAttemptTx = db.transaction((command: {
    attemptId: string;
    now: number;
    instanceId: string;
    producer: string;
    maxCrashes: number;
    reconcileWorkerAttempt?: (input: {
      childJobId: string; childAttemptId: string; childGeneration: number; now: number;
    }) => WorkerAttemptReconciliationSummary;
  }): {
    jobId: string;
    expiredAttemptId: string;
    recoveryAttemptId?: string;
    decision: 'retry' | 'ask_user' | 'dead_letter';
    workerReconciliation?: WorkerAttemptReconciliationSummary;
  } | null => {
    const attempt = getAttemptRow(command.attemptId);
    if (
      !attempt
      || !attempt.task_id
      || ATTEMPT_TERMINAL.has(attempt.status)
      || attempt.lease_expires_at === null
      || attempt.lease_expires_at > command.now
    ) return null;
    const job = getJobRow(attempt.task_id);
    if (!job || job.active_attempt_id !== attempt.attempt_id || JOB_TERMINAL.has(job.status)) return null;

    const ambiguousEffects = db.prepare(
      `SELECT tc.tool_call_id, tc.state AS tool_call_state, tc.result_ref,
              se.effect_state, se.reconciliation_required
         FROM tool_calls tc
         LEFT JOIN side_effect_ledger se ON se.tool_call_id = tc.tool_call_id
        WHERE tc.attempt_id = ? AND tc.generation = ? AND tc.mutates = 1
          AND (tc.state = 'started' OR se.effect_state IN ('started', 'committed', 'partial', 'unknown'))
        ORDER BY tc.created_at, tc.tool_call_id`,
    ).all(attempt.attempt_id, attempt.generation) as Array<{
      tool_call_id: string;
      tool_call_state: string;
      result_ref: string | null;
      effect_state: string | null;
      reconciliation_required: number | null;
    }>;
    const initiallyAmbiguous = ambiguousEffects.length > 0;
    const crashRow = db.prepare('SELECT crash_count FROM tasks WHERE id = ?').get(job.id) as { crash_count: number };
    const crashCount = crashRow.crash_count + 1;
    let attemptStatus: 'unknown' | 'crashed' = initiallyAmbiguous ? 'unknown' : 'crashed';
    const attemptVersion = attempt.state_version + 1;
    const cleared = db.prepare(
      `UPDATE runs
          SET status = ?, state_version = ?, finish_reason = ?,
              completed_at = ?, ended_at = ?,
              lease_id = NULL, lease_owner = NULL, lease_expires_at = NULL,
              lease_heartbeat_at = NULL
        WHERE attempt_id = ? AND state_version = ? AND generation = ?
          AND fence_token = ? AND lease_expires_at <= ?`,
    ).run(
      attemptStatus,
      attemptVersion,
      initiallyAmbiguous ? 'unknown_side_effect' : 'lease_expired',
      command.now,
      command.now,
      attempt.attempt_id,
      attempt.state_version,
      attempt.generation,
      attempt.fence_token,
      command.now,
    );
    if (cleared.changes !== 1) return null;
    const workerReconciliation: WorkerAttemptReconciliationSummary = command.reconcileWorkerAttempt
      ? command.reconcileWorkerAttempt({
        childJobId: job.id,
        childAttemptId: attempt.attempt_id,
        childGeneration: attempt.generation,
        now: command.now,
      })
      : (() => {
        const calls = workerProviderCalls.markAuthorityLostForAttempt({
          childJobId: job.id,
          childAttemptId: attempt.attempt_id,
          childGeneration: attempt.generation,
          kind: 'lease_expired',
          reason: 'attempt_lease_expired',
          idempotencyKey: `worker-authority-lost:${attempt.attempt_id}:${attempt.generation}`,
          now: command.now,
        });
        const reconciled = calls.map((call) => workerProviderCalls.reconcile({
          logicalCallId: call.logicalCallId,
          workerRunId: call.workerRunId,
          childJobId: call.childJobId,
          childAttemptId: call.childAttemptId,
          childGeneration: call.childGeneration,
          physicalAttempts: [],
          unknownSpend: call.state === 'attempting',
          reason: 'attempt_lease_expired',
          idempotencyKey: `worker-reconcile:${call.logicalCallId}:${call.childGeneration}`,
          now: command.now,
        }));
        const retrySafety = reconciled.some((entry) => entry.retrySafety === 'blocked_unknown')
          ? 'blocked_unknown'
          : reconciled.some((entry) => entry.retrySafety === 'unsafe')
            ? 'unsafe'
            : reconciled.some((entry) => entry.retrySafety === 'safe')
              ? 'safe'
              : 'not_applicable';
        return {
          calls: reconciled.length,
          retrySafety,
          outcomeKnowledge: reconciled.map((entry) => entry.outcomeKnowledge),
        } satisfies WorkerAttemptReconciliationSummary;
      })();
    const adoptsCompletedResult = workerReconciliation.recoveryMode === 'adopt_completed_result'
      && ambiguousEffects.every((effect) => effect.tool_call_state === 'completed'
        && effect.result_ref !== null
        && effect.effect_state === 'committed'
        && effect.reconciliation_required === 0);
    const ambiguous = initiallyAmbiguous && !adoptsCompletedResult;
    if (adoptsCompletedResult && attemptStatus === 'unknown') {
      db.prepare(
        `UPDATE runs SET status = 'crashed', finish_reason = 'lease_expired_after_completed_result'
          WHERE attempt_id = ? AND generation = ? AND state_version = ?`,
      ).run(attempt.attempt_id, attempt.generation, attemptVersion);
      attemptStatus = 'crashed';
    }
    if (ambiguous) {
      const effects = db.prepare(
        `SELECT key, tool_call_id, effect_state FROM side_effect_ledger
          WHERE attempt_id = ? AND generation = ?
            AND effect_state IN ('started','committed','partial','unknown')`,
      ).all(attempt.attempt_id, attempt.generation) as Array<{
        key: string; tool_call_id: string; effect_state: string;
      }>;
      db.prepare(
        `UPDATE side_effect_ledger
            SET effect_state = CASE WHEN effect_state = 'started' THEN 'unknown' ELSE effect_state END,
                status = CASE WHEN effect_state = 'started' THEN 'unknown' ELSE status END,
                reconciliation_required = 1, updated_at = ?
          WHERE attempt_id = ? AND generation = ?
            AND effect_state IN ('started','committed','partial','unknown')`,
      ).run(command.now, attempt.attempt_id, attempt.generation);
      db.prepare(
        `UPDATE tool_calls SET state = 'unknown', ended_at = COALESCE(ended_at, ?), updated_at = ?
          WHERE attempt_id = ? AND generation = ? AND state = 'started'`,
      ).run(command.now, command.now, attempt.attempt_id, attempt.generation);
      for (const effect of effects.filter((candidate) => candidate.effect_state === 'started')) {
        appendEvent({
          jobId: job.id,
          runId: attempt.id,
          attemptId: attempt.attempt_id,
          generation: attempt.generation,
          type: 'effect.unknown',
          payload: { effectId: effect.key, toolCallId: effect.tool_call_id, reason: 'lease_expired_during_execution' },
          producer: command.producer,
          idempotencyKey: `effect-crash-unknown:${effect.key}:${attempt.generation}`,
        });
      }
    }
    const workerBlocksRetry = workerReconciliation.retrySafety === 'blocked_unknown'
      || workerReconciliation.retrySafety === 'unsafe';
    if (workerBlocksRetry && attemptStatus !== 'unknown') {
      db.prepare(
        `UPDATE runs SET status = 'unknown', finish_reason = 'worker_provider_outcome_unknown'
          WHERE attempt_id = ? AND generation = ? AND state_version = ?`,
      ).run(attempt.attempt_id, attempt.generation, attemptVersion);
      attemptStatus = 'unknown';
    }
    const decision: 'retry' | 'ask_user' | 'dead_letter' = ambiguous || workerBlocksRetry
      ? 'ask_user'
      : crashCount >= Math.max(1, command.maxCrashes) ? 'dead_letter' : 'retry';
    const recoveryReason = ambiguous
      ? 'unknown_side_effect'
      : workerBlocksRetry ? 'worker_provider_outcome_unknown' : 'lease_expired';

    appendEvent({
      jobId: job.id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: `attempt.${attemptStatus}`,
      payload: { reason: recoveryReason, workerReconciliation },
      producer: command.producer,
      idempotencyKey: `attempt-recovered:${attempt.attempt_id}:${attempt.generation}`,
    });

    if (decision !== 'retry') {
      const jobStatus = decision === 'ask_user' ? 'blocked' : 'dead_letter';
      const jobChanged = db.prepare(
        `UPDATE tasks
            SET status = ?, state_version = state_version + 1,
                active_attempt_id = NULL, crash_count = ?, recovery_state = ?,
                finish_reason = ?, terminal_at = CASE WHEN ? = 'dead_letter' THEN ? ELSE terminal_at END,
                terminal_outcome = CASE WHEN ? = 'dead_letter' THEN 'dead_letter' ELSE terminal_outcome END,
                updated_at = ?
          WHERE id = ? AND state_version = ?`,
      ).run(
        jobStatus,
        crashCount,
        decision === 'ask_user' ? 'user_required' : 'dead_letter',
        decision === 'ask_user' ? recoveryReason : 'crash_loop',
        jobStatus,
        command.now,
        jobStatus,
        command.now,
        job.id,
        job.state_version,
      );
      if (jobChanged.changes !== 1) throw new Error('Recovery Job changed concurrently');
      appendEvent({
        jobId: job.id,
        runId: attempt.id,
        attemptId: attempt.attempt_id,
        generation: attempt.generation,
        type: `job.${jobStatus}`,
        payload: { decision, crashCount },
        producer: command.producer,
        idempotencyKey: `job-recovery:${job.id}:${attempt.generation}`,
      });
      return { jobId: job.id, expiredAttemptId: attempt.attempt_id, decision, workerReconciliation };
    }

    const max = db.prepare(
      `SELECT COALESCE(MAX(attempt_number), 0) AS attempt_number,
              COALESCE(MAX(generation), 0) AS generation
         FROM runs WHERE task_id = ?`,
    ).get(job.id) as { attempt_number: number; generation: number };
    const attemptNumber = max.attempt_number + 1;
    const generation = max.generation + 1;
    const recoveryAttemptId = randomId('attempt');
    const inserted = db.prepare(
      `INSERT INTO runs (
         session_id, instance_id, status, started_at, resume_pending,
         task_id, attempt_id, attempt_number, generation, state_version,
         recovery_of_attempt_id, trigger_reason
       ) VALUES (?, ?, 'queued', ?, 0, ?, ?, ?, ?, 0, ?, 'lease_expired')`,
    ).run(
      attempt.session_id,
      command.instanceId,
      command.now,
      job.id,
      recoveryAttemptId,
      attemptNumber,
      generation,
      attempt.attempt_id,
    );
    const jobChanged = db.prepare(
      `UPDATE tasks
          SET status = 'recovering', state_version = state_version + 1,
              active_attempt_id = ?, crash_count = ?, recovery_state = 'recovering',
              finish_reason = 'lease_expired', updated_at = ?
        WHERE id = ? AND state_version = ?`,
    ).run(recoveryAttemptId, crashCount, command.now, job.id, job.state_version);
    if (jobChanged.changes !== 1) throw new Error('Recovery Job changed concurrently');
    appendEvent({
      jobId: job.id,
      runId: attempt.id,
      attemptId: attempt.attempt_id,
      generation: attempt.generation,
      type: 'job.recovering',
      payload: { crashCount, recoveryAttemptId },
      producer: command.producer,
      idempotencyKey: `job-recovery:${job.id}:${attempt.generation}`,
    });
    appendEvent({
      jobId: job.id,
      runId: Number(inserted.lastInsertRowid),
      attemptId: recoveryAttemptId,
      generation,
      type: 'attempt.created',
      payload: { attemptNumber, recoveryOfAttemptId: attempt.attempt_id, triggerReason: 'lease_expired' },
      producer: command.producer,
      idempotencyKey: `attempt-created:${recoveryAttemptId}`,
    });
    return { jobId: job.id, expiredAttemptId: attempt.attempt_id, recoveryAttemptId, decision, workerReconciliation };
  }).immediate;

  const repository = createRepositorySnapshotAuthority({
    db,
    getJob(jobId) { const row = getJobRow(jobId); return row ? mapJob(row) : null; },
    getAttempt(attemptId) { const row = getAttemptRow(attemptId); return row ? mapAttempt(row) : null; },
    appendJobEvent: appendJobEventTx,
  });
  const changes = createSafeChangeAuthority({
    db,
    repository,
    proof,
    getJob(jobId) { const row = getJobRow(jobId); return row ? mapJob(row) : null; },
    getAttempt(attemptId) { const row = getAttemptRow(attemptId); return row ? mapAttempt(row) : null; },
    appendJobEvent: appendJobEventTx,
  }, opts.safeChangeIo);
  const validation = createStructuredValidationAuthority({
    db,
    repository,
    proof,
    getJob(jobId) { const row = getJobRow(jobId); return row ? mapJob(row) : null; },
    getAttempt(attemptId) { const row = getAttemptRow(attemptId); return row ? mapAttempt(row) : null; },
    appendJobEvent: appendJobEventTx,
  });
  const gitEffects = createGitEffectAuthority({
    db,
    repository,
    proof,
    getJob(jobId) { const row = getJobRow(jobId); return row ? mapJob(row) : null; },
    getAttempt(attemptId) { const row = getAttemptRow(attemptId); return row ? mapAttempt(row) : null; },
    appendJobEvent: appendJobEventTx,
    recordEffectReconciliation: recordEffectReconciliationTx,
  }, opts.gitEffectIo);
  const understanding = createRepositoryUnderstandingAuthority({
    db,
    repository,
    getJob(jobId) { const row = getJobRow(jobId); return row ? mapJob(row) : null; },
    getAttempt(attemptId) { const row = getAttemptRow(attemptId); return row ? mapAttempt(row) : null; },
    appendJobEvent: appendJobEventTx,
  });
  const browser = createBrowserSessionAuthority({
    db,
    proof,
    recordEffectReconciliation: (command) => recordEffectReconciliationTx(command),
  });
  worker = createWorkerAuthority({
    db,
    graph,
    validateActiveFence(command) {
      const attempt = activeFence(
        command.attemptId,
        command.generation,
        command.fenceToken,
        command.now,
      );
      const job = attempt ? getJobRow(command.jobId) : undefined;
      const valid = Boolean(
        attempt
        && attempt.task_id === command.jobId
        && job?.active_attempt_id === command.attemptId
        && !JOB_TERMINAL.has(job.status),
      );
      return { valid, runId: valid ? attempt?.id : undefined };
    },
    appendOrderedEvent(command) {
      const result = appendEvent({
        jobId: command.jobId,
        runId: command.runId,
        attemptId: command.attemptId,
        generation: command.generation,
        type: command.kind,
        payload: command.payload,
        producer: command.producer,
        idempotencyKey: command.idempotencyKey,
      });
      return { duplicate: result.duplicate, sequence: result.jobSequence };
    },
  });
  workerProviderCalls = createWorkerProviderCallAuthority(db, (command) => {
    const attempt = activeFence(
      command.childAttemptId,
      command.childGeneration,
      command.childFenceToken,
      command.now,
    );
    const job = attempt ? getJobRow(command.childJobId) : undefined;
    return Boolean(
      attempt
      && attempt.task_id === command.childJobId
      && job?.active_attempt_id === command.childAttemptId
      && !JOB_TERMINAL.has(job.status),
    );
  }, ({ call, type, payload, idempotencyKey }) => {
    const attempt = getAttemptRow(call.childAttemptId);
    if (!attempt || attempt.task_id !== call.childJobId || attempt.generation !== call.childGeneration) {
      throw new Error('Worker provider reconciliation event lineage is invalid');
    }
    appendEvent({
      jobId: call.childJobId,
      runId: attempt.id,
      attemptId: call.childAttemptId,
      generation: call.childGeneration,
      type,
      payload,
      producer: 'worker-provider-reconciliation',
      idempotencyKey,
    });
  });

  const validateCodingFence = (command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    now?: number;
  }): boolean => {
    const attempt = activeFence(command.attemptId, command.generation, command.fenceToken, command.now);
    const job = attempt ? getJobRow(command.jobId) : undefined;
    return Boolean(
      attempt
      && attempt.task_id === command.jobId
      && job?.active_attempt_id === command.attemptId
      && !JOB_TERMINAL.has(job.status),
    );
  };
  const validateLostCodingAuthority = (command: {
    jobId: string;
    attemptId: string;
    generation: number;
  }): boolean => {
    const attempt = getAttemptRow(command.attemptId);
    const job = attempt ? getJobRow(command.jobId) : undefined;
    return Boolean(
      attempt
      && attempt.task_id === command.jobId
      && attempt.generation === command.generation
      && ['crashed', 'unknown'].includes(attempt.status)
      && job?.active_attempt_id === command.attemptId
      && !JOB_TERMINAL.has(job.status),
    );
  };
  const validateCancelledCodingAuthority = (command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
  }): boolean => {
    const attempt = getAttemptRow(command.attemptId);
    const job = attempt ? getJobRow(command.jobId) : undefined;
    return Boolean(
      attempt
      && attempt.task_id === command.jobId
      && attempt.generation === command.generation
      && attempt.fence_token === command.fenceToken
      && (
        (job?.status === 'cancelling'
          && job.active_attempt_id === command.attemptId
          && !ATTEMPT_TERMINAL.has(attempt.status))
        || (attempt.status === 'cancelled'
          && job?.status === 'cancelled'
          && job.active_attempt_id === null)
      ),
    );
  };
  const validateDiscardCodingAuthority = (command: {
    jobId: string;
    attemptId: string;
    generation: number;
  }): boolean => {
    const attempt = getAttemptRow(command.attemptId);
    const job = attempt ? getJobRow(command.jobId) : undefined;
    const latest = attempt ? db.prepare(
      'SELECT MAX(generation) AS generation FROM runs WHERE task_id=?',
    ).get(command.jobId) as { generation: number | null } : null;
    return Boolean(
      attempt
      && attempt.task_id === command.jobId
      && attempt.generation === command.generation
      && ['crashed', 'unknown', 'failed'].includes(attempt.status)
      && job
      && ['blocked', 'crashed', 'unknown', 'failed'].includes(job.status)
      && (job.active_attempt_id === null || job.active_attempt_id === command.attemptId)
      && latest?.generation === command.generation,
    );
  };
  const validateCodingRecoveryAuthority = (command: {
    jobId: string;
    attemptId: string;
    generation: number;
    fenceToken: string;
    recoveryOfAttemptId: string;
    recoveryOfGeneration: number;
    now?: number;
  }): boolean => {
    if (!validateCodingFence(command)) return false;
    const recovery = getAttemptRow(command.attemptId);
    const predecessor = getAttemptRow(command.recoveryOfAttemptId);
    return Boolean(
      recovery
      && predecessor
      && recovery.task_id === command.jobId
      && predecessor.task_id === command.jobId
      && recovery.recovery_of_attempt_id === predecessor.attempt_id
      && predecessor.generation === command.recoveryOfGeneration
      && ['crashed', 'unknown'].includes(predecessor.status),
    );
  };
  const appendCodingEvent = (command: {
    childJobId: string;
    childAttemptId: string;
    childGeneration: number;
    type: string;
    payload: Record<string, unknown>;
    producer: string;
    idempotencyKey: string;
  }): void => {
    const attempt = getAttemptRow(command.childAttemptId);
    if (!attempt
      || attempt.task_id !== command.childJobId
      || attempt.generation !== command.childGeneration) {
      throw new Error('External coding event lineage is invalid');
    }
    appendEvent({
      jobId: command.childJobId,
      runId: attempt.id,
      attemptId: command.childAttemptId,
      generation: command.childGeneration,
      type: command.type,
      payload: command.payload,
      producer: command.producer,
      idempotencyKey: command.idempotencyKey,
    });
  };
  codingWorkspaces = createExternalCodingWorkspaceAuthority({
    db,
    validateActiveFence: validateCodingFence,
    validateLostAuthority: validateLostCodingAuthority,
    validateCancelledAuthority: validateCancelledCodingAuthority,
    validateDiscardAuthority: validateDiscardCodingAuthority,
    appendEvent: appendCodingEvent,
  });
  coding = createExternalCodingSessionAuthority({
    db,
    worker,
    workspaces: codingWorkspaces,
    validateActiveFence: validateCodingFence,
    validateLostAuthority: validateLostCodingAuthority,
    validateCancelledAuthority: validateCancelledCodingAuthority,
    validateRecoveryAuthority: validateCodingRecoveryAuthority,
    terminateLostProcess: terminatePersistedExternalCodingProcess,
    appendOrderedEvent: appendCodingEvent,
  });
  codingMutations = createExternalCodingMutationAuthority({
    db,
    sessions: coding,
    workspaces: codingWorkspaces,
    repository,
    proof,
  });

  const external = createExternalAuthority({
    db,
    validateLocalAuthority(binding) {
      const job = getJobRow(binding.localJobId);
      const attempt = getAttemptRow(binding.localAttemptId);
      return Boolean(
        job
        && attempt
        && job.active_attempt_id === binding.localAttemptId
        && !JOB_TERMINAL.has(job.status)
        && attempt.task_id === binding.localJobId
        && !ATTEMPT_TERMINAL.has(attempt.status)
        && attempt.generation === binding.localGeneration
        && attempt.fence_token === binding.localFenceToken
        && attempt.lease_expires_at !== null
        && attempt.lease_expires_at > Date.now(),
      );
    },
    validateCancelledLocalAuthority(binding) {
      const job = getJobRow(binding.localJobId);
      const attempt = getAttemptRow(binding.localAttemptId);
      return Boolean(
        job
        && attempt
        && job.status === 'cancelled'
        && job.active_attempt_id === null
        && attempt.task_id === binding.localJobId
        && ATTEMPT_TERMINAL.has(attempt.status)
        && attempt.generation === binding.localGeneration
        && attempt.fence_token === binding.localFenceToken,
      );
    },
  });

  let continuity: ContinuityCheckpointAuthority;
  const engine: JobEngine = {
    graph,
    worker,
    workerProviderCalls,
    coding,
    codingWorkspaces,
    codingMutations,
    get codingPromotions() { return codingPromotions; },
    resources,
    proof,
    projection,
    repository,
    changes,
    validation,
    gitEffects,
    understanding,
    browser,
    skillIntelligence,
    external,
    get continuity() { return continuity; },
    submitJob: submitTx,
    retryJob: retryJobTx,
    getJob(jobId) {
      const row = getJobRow(jobId);
      return row ? mapJob(row) : null;
    },
    getVerificationFailure(jobId) {
      const row = db.prepare('SELECT evidence FROM tasks WHERE id = ?').get(jobId) as { evidence: string | null } | undefined;
      const failures = parseRecord(row?.evidence).failures;
      if (!Array.isArray(failures)) return null;
      for (const failure of failures) {
        if (failure && typeof failure === 'object' && typeof failure.reason === 'string' && failure.reason.trim()) return failure.reason;
      }
      return null;
    },
    listJobs(filters = {}) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filters.sessionId) { clauses.push('session_id = ?'); params.push(filters.sessionId); }
      if (filters.status) { clauses.push('status = ?'); params.push(filters.status); }
      if (filters.rootJobId) { clauses.push('root_job_id = ?'); params.push(filters.rootJobId); }
      if (filters.entryPoint) { clauses.push('entry_point = ?'); params.push(filters.entryPoint); }
      if (filters.terminal === true) clauses.push('terminal_at IS NOT NULL');
      if (filters.terminal === false) clauses.push('terminal_at IS NULL');
      const limit = Math.max(1, Math.min(1_000, filters.limit ?? 100));
      const rows = db.prepare(
        `SELECT id, status, state_version, active_attempt_id, root_job_id,
                parent_task_id, retry_of_job_id, session_id, goal, entry_point, source, workspace_id,
                terminal_at, terminal_outcome, finish_reason, next_event_sequence,
                repository_snapshot_id,automation_id,automation_revision_id,
                automation_occurrence_id
           FROM tasks
          ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}
          ORDER BY created_at ASC, id ASC
          LIMIT ?`,
      ).all(...params, limit) as JobSqlRow[];
      return rows.map(mapJob);
    },
    getChildContract(childJobId) {
      const row = db.prepare('SELECT * FROM child_job_contracts WHERE child_job_id = ?')
        .get(childJobId) as ChildContractRow | undefined;
      return row ? mapChildContract(row) : null;
    },
    listChildContracts(parentJobId) {
      return (db.prepare(
        'SELECT * FROM child_job_contracts WHERE parent_job_id = ? ORDER BY created_at, child_job_id',
      ).all(parentJobId) as ChildContractRow[]).map(mapChildContract);
    },
    recordChildResult: recordChildResultTx,
    getAttempt(attemptId) {
      const row = getAttemptRow(attemptId);
      return row ? mapAttempt(row) : null;
    },
    listAttempts(jobId) {
      const rows = db.prepare(
        `SELECT id, attempt_id, task_id, status, attempt_number, generation,
                state_version, lease_id, lease_owner, lease_expires_at,
                lease_heartbeat_at, fence_token, recovery_of_attempt_id, session_id,
                repository_snapshot_id
           FROM runs WHERE task_id = ? ORDER BY attempt_number`,
      ).all(jobId) as AttemptSqlRow[];
      return rows.map(mapAttempt);
    },
    listEvents(jobId, afterSequence = 0) {
      const rows = db.prepare(
        `SELECT id, job_sequence, job_id, attempt_id, kind, payload, producer,
                generation, idempotency_key, ts
           FROM run_events
          WHERE job_id = ? AND job_sequence > ?
          ORDER BY job_sequence`,
      ).all(jobId, afterSequence) as Array<{
        id: number;
        job_sequence: number;
        job_id: string;
        attempt_id: string | null;
        kind: string;
        payload: string;
        producer: string | null;
        generation: number | null;
        idempotency_key: string;
        ts: number;
      }>;
      return rows.map((row) => {
        let payload: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(row.payload);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
          }
        } catch { /* malformed legacy payload remains null */ }
        return {
          eventId: row.id,
          jobSequence: row.job_sequence,
          jobId: row.job_id,
          attemptId: row.attempt_id,
          type: row.kind,
          payload,
          producer: row.producer,
          generation: row.generation,
          idempotencyKey: row.idempotency_key,
          createdAt: row.ts,
        };
      });
    },
    appendJobEvent: appendJobEventTx,
    transitionJob: transitionJobTx,
    finalizeJob(command) {
      const result = finalizeJobTx(command);
      if (result.applied) {
        graph.settle(command.jobId, command.status, command.producer, `graph-settled:${command.eventIdempotencyKey}`, command.now);
      }
      return result;
    },
    cancelJob(command) {
      const result = cancelJobTx(command);
      if (result.applied) graph.settle(command.jobId, 'cancelled', command.producer, `graph-cancelled:${command.eventIdempotencyKey}`, command.now);
      return result;
    },
    pauseJob: pauseJobTx,
    resumeJob: resumeJobTx,
    transitionAttempt: transitionAttemptTx,
    claimAttempt: claimAttemptTx,
    detachAttemptForHost: detachAttemptForHostTx,
    reattachAttempt: reattachAttemptTx,
    renewAttemptLease: renewAttemptTx,
    createRecoveryAttempt: recoveryTx,
    prepareToolCall: prepareToolCallTx,
    resolveToolCallApproval: resolveToolCallApprovalTx,
    startToolCall: startToolCallTx,
    completeToolCall: completeToolCallTx,
    attachToolVerification: attachToolVerificationTx,
    recordEffectReconciliation: recordEffectReconciliationTx,
    listEffectReconciliations(effectId) {
      const rows = db.prepare(
        `SELECT reconciliation_id, effect_id, job_id, attempt_id, generation,
                outcome, confidence, evidence_json, retry_recommendation,
                human_resolution_required, created_at
           FROM effect_reconciliations WHERE effect_id = ?
          ORDER BY created_at ASC, rowid ASC`,
      ).all(effectId) as Array<{
        reconciliation_id: string; effect_id: string; job_id: string; attempt_id: string;
        generation: number; outcome: EffectReconciliationOutcome; confidence: EffectReconciliationConfidence;
        evidence_json: string; retry_recommendation: EffectRetryRecommendation;
        human_resolution_required: number; created_at: number;
      }>;
      return rows.map((row) => ({
        reconciliationId: row.reconciliation_id,
        effectId: row.effect_id,
        jobId: row.job_id,
        attemptId: row.attempt_id,
        generation: row.generation,
        outcome: row.outcome,
        confidence: row.confidence,
        evidence: JSON.parse(row.evidence_json) as Record<string, unknown>,
        retryRecommendation: row.retry_recommendation,
        humanResolutionRequired: row.human_resolution_required === 1,
        createdAt: row.created_at,
      }));
    },
    listEffectsRequiringReconciliation(jobId) {
      const rows = db.prepare(
        `SELECT key, job_id, attempt_id, generation, effect_kind, target,
                retry_safety, idempotency_key, reconciliation_data_json, effect_state
           FROM side_effect_ledger
          WHERE job_id = ? AND reconciliation_required = 1
          ORDER BY attempted_at ASC, key ASC`,
      ).all(jobId) as Array<{
        key: string; job_id: string; attempt_id: string; generation: number;
        effect_kind: string; target: string | null; retry_safety: EffectRetrySafety;
        idempotency_key: string | null; reconciliation_data_json: string | null; effect_state: string;
      }>;
      return rows.map((row) => {
        let reconciliationData: EffectReconciliationData | null = null;
        try {
          reconciliationData = row.reconciliation_data_json
            ? JSON.parse(row.reconciliation_data_json) as EffectReconciliationData
            : null;
        } catch { reconciliationData = null; }
        return {
          effectId: row.key, jobId: row.job_id, attemptId: row.attempt_id,
          generation: row.generation, kind: row.effect_kind, target: row.target,
          retrySafety: row.retry_safety, idempotencyKey: row.idempotency_key,
          reconciliationData, effectState: row.effect_state,
        };
      });
    },
    recoverExpiredAttempts(command) {
      const now = command.now ?? Date.now();
      const rows = db.prepare(
        `SELECT r.attempt_id
           FROM runs r
           JOIN tasks t ON t.active_attempt_id = r.attempt_id
          WHERE r.lease_expires_at IS NOT NULL AND r.lease_expires_at <= ?
            AND r.status NOT IN ('succeeded','completed','failed','cancelled','timed_out','crashed','unknown','interrupted')
            AND t.status NOT IN ('cancelled','completed','failed','dead_letter','completed_unverified','verification_failed','abandoned')
          ORDER BY r.lease_expires_at ASC, r.id ASC`,
      ).all(now) as Array<{ attempt_id: string }>;
      const decisions: Array<{
        jobId: string;
        expiredAttemptId: string;
        recoveryAttemptId?: string;
        decision: 'retry' | 'ask_user' | 'dead_letter';
      }> = [];
      for (const row of rows) {
        const result = recoverExpiredAttemptTx({ ...command, now, attemptId: row.attempt_id });
        if (result) decisions.push(result);
      }
      return decisions;
    },
    reconcileHistoricalDeniedActions: reconcileHistoricalDeniedActionsTx,
  };
  codingPromotions = createExternalCodingPromotionAuthority({ db, engine });
  continuity = createContinuityCheckpointAuthority({ db, engine });
  return engine;
}
