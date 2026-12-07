/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * core/v4/daemon/dispatcher/realAgentRunner.ts — v4.5 Phase 7.
 *
 * Replaces the Phase 5a placeholder runner with a real
 * `AidenAgent.runConversation` invocation.
 *
 * Why this is a *factory* + *injectable agent builder* rather than
 * a direct `new AidenAgent(...)` call: the daemon module sits
 * BELOW the CLI in the import graph — pulling provider /
 * toolExecutor / plannerGuard / honesty / skillTeacher / ...
 * construction into `core/v4/daemon` would invert the dependency
 * direction. Instead, the CLI (which already owns agent
 * construction for the REPL) injects an `AgentBuilder` function
 * the runner calls per turn. Tests pass stubs.
 *
 * Bootstrap wiring (in `bootstrap.ts`):
 *
 *   - When AIDEN_DAEMON=1 AND an `agentBuilder` is provided →
 *     `createRealAgentRunner({ ..., agentBuilder })` is the
 *     dispatcher's runner factory.
 *   - When no builder is provided → falls back to the Phase 5a
 *     placeholder (still useful for rails-only integration tests
 *     and for environments where the user has no provider
 *     configured yet).
 *
 * Lifecycle per claim:
 *
 *   1. evaluatePreTurn — global daily budget check; reject with
 *      `trigger_quota` tag when exhausted.
 *   2. resolveDaemonModel — trigger spec → env → persisted chain.
 *   3. buildDaemonApprovalCallbacks — non-interactive auto-decide
 *      per Q-P7-1a policy.
 *   4. createPerTurnBudgetWatcher — per-trigger soft cap; AbortSignal
 *      threads into the agent invocation.
 *   5. runStore.create() → runId; emit `dispatcher:invoked` with
 *      sessionId, model, modelSource, policy, dailySnapshot.
 *   6. Build initial history via buildInitialHistory(input).
 *   7. agentBuilder({...}) → AidenAgent (caller-injected).
 *   8. agent.runConversation(history) — major events emitted via
 *      onToolCall + onBudgetWarning hooks → run_events.
 *   9. Post-turn: consumePostTurn updates daily tracker; emit
 *      `dispatcher:completed` with finishReason + totalTokens +
 *      classification + retry decision.
 *  10. Map AidenAgentResult → DaemonAgentResult.
 *
 * Failure handling: any throw or `finishReason: 'error'` is
 * surfaced via DaemonAgentResult — the dispatcher (caller) maps
 * to triggerBus.markFailed / deadLetter per the retry matrix.
 */

import type {
  AidenAgent,
  AidenAgentResult,
} from '../../aidenAgent';
import type { Message, ToolCallRequest, ToolCallResult } from '../../../../providers/v4/types';
import {
  currentProviderAttemptLedger,
  runWithProviderUsageContext,
} from '../../../../providers/v4/providerAttemptAccounting';
import type { Db } from '../db/connection';
import type { RunStore } from '../runStore';
// v4.10 Slice 10.2b — shared (category, kind) taxonomy.
import { categorizeEvent } from '../eventCategories';
import type { ResourceRegistry } from '../resourceRegistry';
import type { TriggerRowSql } from '../db/schema/v1.spec';
import type {
  DaemonAgentInput,
  DaemonAgentResult,
  DaemonAgentRunner,
} from './agentRunner';
import { buildInitialHistory } from './agentRunner';
import { computeTaskFinalization } from '../../taskVerification';
import { mapTaskOutcomePresentation, taskOutcomeInputFromFinalization } from '../../taskOutcomePresentation';
import { emitArtifactVerified, emitCostUpdated, type PillarEventSink } from '../../pillarEvents';
import { operatorStatusMessage } from '../../operatorStatusMessage';
import type { TaskStore } from '../taskStore';
import type { SessionStore, MessageRecord } from '../../sessionStore';
import {
  captureArtifactFromTrace,
  type ArtifactStore,
  type TraceEntryLike,
} from '../artifactStore';
import type { JobEngine } from '../jobEngine';
import { bindResumableDurableToolCalls } from '../jobExecutionContext';
import { createJobControlAuthority, type JobControlAuthority } from '../jobControlAuthority';
import {
  createDurableJobLifecycleScope,
  DurableJobHostDetachedError,
  executeDurableJob,
  type DurableJobHandle,
  type DurableJobDisposition,
  type DurableJobLifecycleScope,
} from '../jobLifecycle';
import { createAutomationApprovalContinuationAuthority } from '../../automation/approvalContinuation';
import {
  resolveDaemonModel,
} from './resolveModel';
import type { ResolvedDaemonModel } from './resolveModel';
import {
  buildDaemonApprovalCallbacks,
  DEFAULT_DAEMON_APPROVAL_POLICY,
  isDaemonApprovalPolicy,
} from './daemonApproval';
import type { DaemonApprovalPolicy } from './daemonApproval';
import {
  createDailyBudgetTracker,
  createLedgerDailyBudgetTracker,
  type DailyBudgetTracker,
} from './dailyBudgetTracker';
import {
  evaluatePreTurn,
  consumePostTurn,
  createPerTurnBudgetWatcher,
} from './budgetGate';
import {
  executeReadOnlyRepositoryWorker,
  type ReadOnlyWorkerProviderResolver,
} from '../../worker/readOnlyRepositoryWorker';
import type { RecoverExternalCodingSessionRequest, RecoveredExternalCodingSession } from '../../coding/recovery';
import { boundedChatHistory, readConversationExecution } from '../../conversationExecution';
import type { AutomationDeliverySpec, ScriptSpec } from '../../automation/types';

// ── Public types ───────────────────────────────────────────────────────────

/**
 * Caller-injected builder. Receives the per-turn context + a set
 * of pre-built hooks the runner wants the agent to expose; returns
 * a fully-constructed AidenAgent the runner can call
 * `runConversation` on.
 *
 * The builder is responsible for plumbing:
 *   - provider (resolved per-turn via input.resolvedModel)
 *   - toolExecutor (full surface for Phase 7 per Q-P7-5a)
 *   - tools (full surface)
 *   - approval engine wired with input.approvalCallbacks
 *   - sessionId set on the agent
 *   - onToolCall wired to input.hooks.onToolCall
 *   - onBudgetWarning wired to input.hooks.onBudgetWarning
 *
 * Everything else (memory, planner-guard, honesty, skills) is at
 * the builder's discretion — daemon-mode CAN reuse the same moat
 * pieces the REPL does, or skip them for speed. That choice lives
 * in `bootstrap.ts` / the CLI's `installDaemonAgentBuilder()` hook.
 */
export type AgentBuilder = ((input: {
  sessionId:        string;
  executionMode?: 'chat' | 'work';
  requireBoundProvider?: boolean;
  resolvedModel:    ResolvedDaemonModel;
  managedAccountId?: string;
  managedPaymentId?: string;
  approvalPolicy:   DaemonApprovalPolicy;
  approvalMode:     'policy' | 'always';
  approvalCallbacks: ReturnType<typeof buildDaemonApprovalCallbacks>;
  hooks: {
    onToolCall:        (call: ToolCallRequest, phase: 'before' | 'after', result?: ToolCallResult) => void;
    onBudgetWarning:   (level: 'caution' | 'warning', turn: number, max: number) => void;
  };
  abortSignal:      AbortSignal;
}) => Promise<AidenAgent> | AidenAgent) & {
  resolveReadOnlyWorkerProvider?: ReadOnlyWorkerProviderResolver;
  recoverExternalCoding?: (
    input: Omit<RecoverExternalCodingSessionRequest, 'verify'>,
  ) => Promise<RecoveredExternalCodingSession>;
  executeAutomationScript?: (input: {
    spec: ScriptSpec;
    approvalMode: 'policy' | 'always';
    approvalCallbacks: ReturnType<typeof buildDaemonApprovalCallbacks>;
    signal: AbortSignal;
    onToolCall: (call: ToolCallRequest, phase: 'before' | 'after', result?: ToolCallResult) => void;
  }) => Promise<readonly ToolCallResult[]>;
  executeAutomationDelivery?: (input: {
    spec: AutomationDeliverySpec;
    occurrenceId: string;
    content: string;
    approvalMode: 'policy' | 'always';
    approvalCallbacks: ReturnType<typeof buildDaemonApprovalCallbacks>;
    signal: AbortSignal;
    onToolCall: (call: ToolCallRequest, phase: 'before' | 'after', result?: ToolCallResult) => void;
  }) => Promise<ToolCallResult>;
};

export interface CreateRealAgentRunnerOptions {
  db:                Db;
  runStore:          RunStore;
  /** Production Job/Attempt authority. Optional only for legacy test fixtures. */
  jobEngine?:         JobEngine;
  /**
   * v4.13 Gap 4 — when provided, every daemon run gets a durable task
   * row (the job-card): created at claim (or reused on resume), then
   * finalized through the same verify-before-done gate the REPL uses
   * (computeTaskFinalization). Optional so rails-only tests and
   * placeholder environments keep working unchanged.
   */
  taskStore?:        TaskStore;
  /** Optional durable conversation history for Workbench and compatible ingress. */
  sessionStore?:     SessionStore;
  /** Existing durable artifact authority. File-producing trace entries are
   * registered only after the authoritative Job lifecycle accepts settlement. */
  artifactStore?:    ArtifactStore;
  resourceRegistry?: ResourceRegistry;
  log?:              (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** Builds AidenAgent per turn (caller-injected). */
  agentBuilder:      AgentBuilder;
  /** Override the persisted-default model. Tests pass a stub. */
  persistedDefault?: { provider: string; model: string };
  /** Override global daily budget (null = unlimited; reads AIDEN_DAEMON_DAILY_BUDGET when omitted). */
  dailyBudget?:      number | null;
  /** Test-only override clock. */
  now?:              () => number;
  /** Existing authority used by a canonical lifecycle projection adapter. */
  jobControlAuthority?: JobControlAuthority;
  /** Canonical Attempt cancellation signal supplied to the execution adapter. */
  executionSignal?: AbortSignal;
  /** Optional owner that drains canonical lifecycle work before durable stores close. */
  lifecycleScope?: DurableJobLifecycleScope;
  /** A restartable entry point detaches active Attempts during host shutdown so
   * the same generation/fence can be reclaimed instead of changing user intent. */
  detachJobsOnDispose?: boolean;
  /** Entry-point adapter for an exact interactive approval surface. */
  approvalCallbacksFactory?: (input: {
    policy: DaemonApprovalPolicy;
    runId: number;
    admission: DaemonAgentInput['admission'];
    signal?: AbortSignal;
    fallback: ReturnType<typeof buildDaemonApprovalCallbacks>;
  }) => ReturnType<typeof buildDaemonApprovalCallbacks>;
  /** Internal durable-wrapper seam: collect candidates without persisting them
   * before generation/fence/lease settlement has succeeded. */
  artifactCandidateSink?: (entries: readonly TraceEntryLike[]) => void;
  /** The outer durable lifecycle projects the final assistant reply only after
   * canonical parent/child settlement has been reconciled. */
  deferAssistantProjection?: boolean;
  conversationExecutionMode?: 'chat' | 'work';
}

const RUN_EVENT_INLINE_BYTES = 4096;

function assistantReplyEventChunks(text: string): string[] {
  const codePoints = Array.from(text);
  const chunks: string[] = [];
  let start = 0;
  while (start < codePoints.length) {
    let low = start + 1;
    let high = codePoints.length;
    let best = start;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = codePoints.slice(start, middle).join('');
      if (Buffer.byteLength(JSON.stringify({ text: candidate }), 'utf8') <= RUN_EVENT_INLINE_BYTES) {
        best = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best === start) throw new Error('assistant reply contains an event chunk larger than the durable inline limit');
    chunks.push(codePoints.slice(start, best).join(''));
    start = best;
  }
  return chunks;
}

// ── Implementation ─────────────────────────────────────────────────────────

const ENV_DAEMON_MODEL  = 'AIDEN_DAEMON_MODEL';
const ENV_DAILY_BUDGET  = 'AIDEN_DAEMON_DAILY_BUDGET';

export function createRealAgentRunner(
  opts: CreateRealAgentRunnerOptions,
): DaemonAgentRunner {
  const log = opts.log ?? (() => { /* silent */ });
  const now = opts.now ?? Date.now;
  const configuredBudget = opts.dailyBudget ?? readDailyBudgetFromEnv();
  const usageLedger = currentProviderAttemptLedger();
  const tracker: DailyBudgetTracker = usageLedger
    ? createLedgerDailyBudgetTracker({
        ledger: usageLedger,
        budget: configuredBudget,
        entryPoint: 'daemon',
      })
    : createDailyBudgetTracker({ db: opts.db, budget: configuredBudget });
  const jobControls = opts.jobControlAuthority ?? (opts.jobEngine
    ? createJobControlAuthority({ db: opts.db, jobEngine: opts.jobEngine })
    : null);

  if (opts.jobEngine && jobControls) {
    const lifecycleScope = opts.lifecycleScope ?? createDurableJobLifecycleScope();
    const durableOptions = { ...opts, jobEngine: opts.jobEngine, lifecycleScope };
    return {
      invoke: (input) => invokeDurableDaemon(input, durableOptions, jobControls),
      dispose: (reason) => lifecycleScope.dispose(reason),
    };
  }

  return {
    async invoke(input: DaemonAgentInput): Promise<DaemonAgentResult> {
      const dailyBudget = opts.dailyBudget ?? readDailyBudgetFromEnv();
      let durableJobId: string | null = input.admission?.jobId ?? null;
      let durableAttemptId: string | null = input.admission?.attemptId ?? null;
      let durableRunId: number | null = input.admission?.runId ?? null;
      let durableGeneration: number | null = input.admission?.generation ?? null;
      let pausedAtBoundary = false;

      // ── 1: pre-turn budget gate ────────────────────────────────────────
      const verdict = evaluatePreTurn({ tracker, dailyBudget, now: now() });
      if (!verdict.allowed) {
        // Reject without invoking the agent. Surface as trigger_quota.
        const runId = durableRunId ?? opts.runStore.create({
          sessionId: input.sessionId, instanceId: input.instanceId,
          triggerEventId: input.triggerEventId, status: 'running',
        });
        // v4.10 Slice 10.2b — rich emission with the daemon taxonomy.
        opts.runStore.emitEventRich({
          runId,
          category:  'dispatcher',
          kind:      'dispatcher.rejected',
          name:      'dispatcher:rejected',
          sessionId: input.sessionId,
          status:    'blocked',
          summary:   `rejected: ${verdict.reason ?? 'trigger_quota'}`,
          payload: {
            reason:        verdict.reason ?? 'trigger_quota',
            dailySnapshot: verdict.daily,
          },
          visibility: 'system',
          source:     'daemon',
        });
        opts.runStore.setStatus(runId, 'failed', { finishReason: 'budget_exhausted' });
        log('warn', `[real-runner] rejected eventId=${input.triggerEventId}: ${verdict.reason}`);
        return {
          runId,
          finishReason: 'error',
          error:        verdict.reason ?? 'trigger_quota: daily budget exhausted',
        };
      }

      // ── 2: resolve model from chain ───────────────────────────────────
      const triggerSpec = readTriggerSpec(opts.db, input.triggerContext.triggerId);
      const admittedBinding = readTriggerEventModelBinding(opts.db, input.triggerEventId);
      const scheduled = durableJobId ? (opts.db.prepare(
        'SELECT r.spec_json,d.commercial_context FROM automation_occurrences o JOIN automation_revisions r ON r.revision_id=o.revision_id JOIN automation_definitions d ON d.automation_id=o.automation_id WHERE o.job_id=?',
      ).get(durableJobId) as { spec_json: string; commercial_context: string } | undefined) : undefined;
      const managedTest = scheduled ? (JSON.parse(scheduled.spec_json) as import('../../automation/types').AutomationRevisionSpec).managedTest : undefined;
      if (scheduled?.commercial_context === 'managed-test' && !managedTest) throw new Error('Managed TEST schedule binding unavailable.');
      const resolved = resolveDaemonModel({
        triggerSpec: {
          provider: managedTest ? 'aiden-managed' : admittedBinding?.provider ?? triggerSpec?.provider ?? null,
          model:    managedTest?.routeId ?? admittedBinding?.model ?? triggerSpec?.model ?? null,
        },
        envOverride: process.env[ENV_DAEMON_MODEL],
        persistedDefault: opts.persistedDefault ?? { provider: '', model: '' },
      });

      // An existing Job pins provider default even if a later selection changes.
      if (admittedBinding) resolved.reasoningEffort = admittedBinding.reasoningEffort ?? null;

      // ── 3: approval callbacks ─────────────────────────────────────────
      const approvalPolicy: DaemonApprovalPolicy =
        triggerSpec?.daemonApproval && isDaemonApprovalPolicy(triggerSpec.daemonApproval)
          ? triggerSpec.daemonApproval
          : DEFAULT_DAEMON_APPROVAL_POLICY;

      // ── 4: per-turn budget watcher ────────────────────────────────────
      const perTurnWatcher = createPerTurnBudgetWatcher({
        maxTokensPerFire: triggerSpec?.maxTokensPerFire ?? null,
      });

      // ── 5: task row (job-card) + run row + dispatcher:invoked event ───
      //
      // v4.13 Gap 4 — daemon runs now carry the same durable job-card the
      // REPL writes: created fresh per run, or REUSED when this is a
      // resume (the card accumulates evidence across attempts). Best-
      // effort — a card failure never blocks dispatch.
      let taskId: string | null = durableJobId;
      if (opts.taskStore) {
        try {
          if (input.resume?.taskId && opts.taskStore.get(input.resume.taskId)) {
            taskId = input.resume.taskId;
            opts.taskStore.setStatus(taskId, 'active');   // card wakes with the run
          } else {
            taskId = opts.taskStore.create({
              title:     input.initialMessage,
              goal:      input.initialMessage,
              sessionId: input.sessionId,
              channelId: 'daemon',
              status:    'active',
            });
          }
        } catch { taskId = null; }
      }
      const runId = durableRunId ?? opts.runStore.create({
        sessionId: input.sessionId, instanceId: input.instanceId,
        triggerEventId: input.triggerEventId, status: 'running',
        ...(taskId ? { taskId } : {}),
      });
      opts.runStore.emitEventRich({
        runId,
        category:  'dispatcher',
        kind:      'dispatcher.invoked',
        name:      'dispatcher:invoked',
        sessionId: input.sessionId,
        summary:   `${input.triggerContext.source}/${input.triggerContext.triggerId}`,
        payload: {
          source:        input.triggerContext.source,
          triggerId:     input.triggerContext.triggerId,
          eventId:       input.triggerEventId,
          sessionId:     input.sessionId,
          templated:     input.triggerContext.promptTemplate !== null,
          messageLen:    input.initialMessage.length,
          attempt:       input.triggerContext.attempt,
          maxAttempts:   input.triggerContext.maxAttempts,
          model:         resolved.model,
          provider:      resolved.provider,
          modelSource:   resolved.source,
          approvalPolicy,
          dailySnapshot: verdict.daily,
          maxTokensPerFire: triggerSpec?.maxTokensPerFire ?? null,
        },
        visibility: 'system',
        source:     'daemon',
      });

      const fallbackApprovalCallbacks = buildDaemonApprovalCallbacks({
        policy:   approvalPolicy,
        runStore: opts.runStore,
        runId,
        log:      (lvl, msg) => log(lvl, msg),
      });
      const approvalCallbacks = opts.approvalCallbacksFactory?.({
        policy: approvalPolicy,
        runId,
        admission: input.admission,
        signal: opts.executionSignal,
        fallback: fallbackApprovalCallbacks,
      }) ?? fallbackApprovalCallbacks;

      // ── 6: initial history ────────────────────────────────────────────
      if (opts.sessionStore) {
        const title = input.initialMessage.trim().split(/\r?\n/, 1)[0]?.slice(0, 120) ?? '';
        opts.sessionStore.ensureSession(input.sessionId, title ? { title } : {});
      }
      const durableHistory = loadDurableHistory(opts.sessionStore, input);
      const executionMode = managedTest ? 'chat' : durableJobId && opts.jobEngine
        ? readConversationExecution(opts.jobEngine, durableJobId) ?? 'work' : opts.conversationExecutionMode ?? 'work';
      const chatOnly = executionMode === 'chat';
      const history: Message[] = chatOnly ? boundedChatHistory(durableHistory.messages, input.initialMessage) : durableHistory.messages;
      if (!chatOnly && durableHistory.resumePendingToolCallIds.length > 0 && durableJobId) {
        bindResumableDurableToolCalls(durableHistory.resumePendingToolCallIds);
      }

      // ── 7: build agent via injected factory ───────────────────────────
      let agent: AidenAgent;
      const startedAt = now();
      try {
        agent = await opts.agentBuilder({
          sessionId:        input.sessionId,
          executionMode,
          requireBoundProvider: admittedBinding !== null && admittedBinding !== undefined,
          resolvedModel:    resolved,
          managedAccountId: managedTest?.accountId ?? admittedBinding?.managedAccountId,
          managedPaymentId: managedTest ? undefined : admittedBinding?.managedPaymentId,
          approvalPolicy,
          approvalMode:     input.automationApprovalMode ?? 'policy',
          approvalCallbacks,
          hooks: {
            onToolCall: (call, phase, result) => emitToolEvent(opts.runStore, runId, input.sessionId, call, phase, result, startedAt, now),
            onBudgetWarning: (level, turn, max) => {
              opts.runStore.emitEventRich({
                runId,
                category:  'dispatcher',
                kind:      'dispatcher.budget_warning',
                name:      'budget_warning',
                sessionId: input.sessionId,
                status:    'warn',
                summary:   `budget ${level}: turn=${turn} max=${max}`,
                payload:   { level, turn, max },
                visibility:'system',
                source:    'daemon',
              });
            },
          },
          abortSignal: perTurnWatcher.signal,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log('error', `[real-runner] agentBuilder threw eventId=${input.triggerEventId}: ${msg}`);
        opts.runStore.emitEventRich({
          runId,
          category:  'dispatcher',
          kind:      'dispatcher.builder_failed',
          name:      'dispatcher:builder_failed',
          sessionId: input.sessionId,
          status:    'failed',
          summary:   `agentBuilder threw: ${msg.slice(0, 120)}`,
          payload:   { error: msg },
          visibility:'system',
          source:    'daemon',
        });
        opts.runStore.setStatus(runId, 'failed', { finishReason: 'error' });
        return { runId, finishReason: 'error', error: msg };
      }

      // ── 8: invoke runConversation ─────────────────────────────────────
      let result: AidenAgentResult | null = null;
      let invocationError: string | null = null;
      let streamed = '';
      let lastFlush = -Infinity;
      const flushChat = () => {
        if (!streamed) return;
        for (const text of assistantReplyEventChunks(streamed)) {
          opts.runStore.emitEventRich({ runId, category: 'assistant', kind: 'assistant.stream', name: 'assistant_stream', sessionId: input.sessionId,
            payload: { text }, visibility: 'user', source: 'daemon' });
        }
        streamed = '';
        lastFlush = now();
      };
      // v4.13 Gap 4 — the model's own done-declaration (ui_task_done
      // status) feeds the verify-before-done gate below, same as the REPL.
      let declaredTaskStatus: string | null = null;
      try {
        const invocationSignals = [perTurnWatcher.signal];
        if (opts.executionSignal) invocationSignals.push(opts.executionSignal);
        const invocationSignal = invocationSignals.length === 1
          ? invocationSignals[0]!
          : AbortSignal.any(invocationSignals);
        const invokeAgent = () => runWithProviderUsageContext({
          sessionId: input.sessionId,
          taskId,
          runId,
          jobId: durableJobId,
          attemptId: durableAttemptId,
          attemptGeneration: durableGeneration,
          entryPoint: 'daemon',
        }, () => agent.runConversation(history, {
          sessionId: input.sessionId,
          taskId,
          runId,
          entryPoint: 'daemon',
          signal: invocationSignal,
          ...(chatOnly ? { stream: true, onDelta: (text: string) => {
            if (invocationSignal.aborted) return;
            streamed += text;
            if (now() - lastFlush >= 40 || streamed.length >= 2000) flushChat();
          } } : {}),
          resumePendingToolCallIds: chatOnly ? [] : durableHistory.resumePendingToolCallIds,
          onConversationCheckpoint: (messages) => {
            persistDurableConversationCheckpoint(
              opts.sessionStore,
              input,
              messages,
              opts.deferAssistantProjection === true,
            );
          },
          waitForResumeIfPaused: async () => {
            if (!jobControls || !durableJobId) return;
            const paused = jobControls.commands.applyPendingAtBoundary({ jobId: durableJobId, now: now() });
            if (!paused.applied) return;
            pausedAtBoundary = true;
            throw new Error('Durable Job paused at safe boundary');
          },
          // The agent honours its own abort signal via per-tool aborts;
          // tools that respect AbortSignal (shell_exec, fetch_*) will
          // bail when perTurnWatcher trips.
          //
          // Note: runConversation doesn't currently take an abort
          // signal in its options — the budget watcher is best-effort
          // observability via tally(). Future enhancement: thread the
          // signal into the loop body via options.
          //
          // v4.10 Slice 10.2 — closes the Phase 2.4 comment debt:
          // serialize ui_* events to the dispatcher's run_events
          // stream keyed on the active runId. Daemon-fired turns have
          // no human watching, so no render call here (matches the
          // pre-Slice-10.2 no-render contract). Persistence-only.
          // try/catch matches the chatSession + aidenCLI sites — a
          // locked DB or schema drift must not crash dispatch.
          onUiEvent: (name: string, args: Record<string, unknown>) => {
            if (name === 'ui_task_done' && typeof args.status === 'string') {
              declaredTaskStatus = args.status;   // last one wins
            }
            // v4.10 Slice 10.2b — rich emission via the shared
            // categoriser so daemon-fired UI events line up with
            // REPL-fired ones in trace_query results.
            try {
              const tags = categorizeEvent(name);
              opts.runStore.emitEventRich({
                runId,
                category:  tags.category,
                kind:      tags.kind,
                name,
                sessionId: input.sessionId,
                payload:   args,
                visibility:'model',
                source:    'daemon',
              });
            } catch { /* persistence faults must never break dispatch */ }
          },
        }));
        result = await invokeAgent();
        if (result.toolCallTrace?.length) {
          const trace = result.toolCallTrace as readonly TraceEntryLike[];
          if (opts.artifactCandidateSink) opts.artifactCandidateSink(trace);
          else if (opts.artifactStore) registerArtifacts(opts, trace, input.sessionId, runId, durableJobId);
        }
        // Stamp the actual token usage onto the watcher for the
        // post-turn snapshot below.
        const tokens = extractLedgerTokens(runId) ?? extractTokens(result);
        if (tokens > 0) perTurnWatcher.tally(tokens);
      } catch (e) {
        // Physical cancellation cleanup is part of durable outcome authority.
        // Let the outer lifecycle classify it as unknown instead of reducing it
        // to an ordinary invocation failure inside this projection adapter.
        if (e instanceof Error && e.name === 'PhysicalCancellationUnverifiedError') throw e;
        invocationError = e instanceof Error ? (e.stack ?? e.message) : String(e);
        log('error', `[real-runner] runConversation threw eventId=${input.triggerEventId}: ${invocationError.slice(0, 500)}`);
      } finally {
        flushChat();
      }

      if (pausedAtBoundary) {
        try {
          opts.runStore.emitEventRich({
            runId,
            category: 'dispatcher',
            kind: 'dispatcher.paused',
            name: 'dispatcher:paused',
            sessionId: input.sessionId,
            status: 'paused',
            summary: 'paused at safe boundary',
            payload: { jobId: durableJobId, attemptId: durableAttemptId, generation: durableGeneration },
            visibility: 'system',
            source: 'daemon',
          });
        } catch { /* the authoritative Job event is already durable */ }
        return { runId, finishReason: 'interrupted', error: 'paused' };
      }

      if (durableJobId && durableAttemptId && durableGeneration !== null) {
        currentProviderAttemptLedger()?.reconcileJobLinkage({
          taskId: durableJobId,
          runId,
          jobId: durableJobId,
          attemptId: durableAttemptId,
          attemptGeneration: durableGeneration,
        });
      }

      // Route the agent's final WRITTEN reply to consumers. The CLI renders
      // `result.finalContent` as the agent's turn; the web dashboard has no other
      // channel for it (tool detail rides the tool_call_* events), so surface it
      // as a dedicated run_event it can render as the assistant's chat message.
      // Persistence-only — a locked DB must never break dispatch.
      const finalReply = result?.finalContent ?? '';
      if (!opts.deferAssistantProjection) {
        projectDurableAssistantReply(opts.runStore, input, runId, finalReply);
        persistDurableAssistantReply(opts.sessionStore, input, finalReply, invocationError);
      }

      // ── 9: post-turn budget consume + dispatcher:completed ─────────────
      const finalSnapshot = consumePostTurn({
        tracker,
        actualTokens: perTurnWatcher.used(),
        dailyBudget,
        now:          now(),
      });

      let finishReason = pickFinishReason(result, invocationError, perTurnWatcher.hit());
      // A turn that ran ZERO iterations never entered the loop — no provider call
      // was made, finalContent is ''. It must NOT be reported as a clean
      // finish=stop (which computeTaskFinalization would then verify as
      // `completed`). Confirming the shape of a turn that never happened is the
      // exact failure this product exists to prevent, so surface it honestly.
      if (finishReason === 'stop' && result?.turnCount === 0) {
        finishReason = 'error';
        invocationError = invocationError ?? 'no_turn: the agent loop ran zero iterations — no provider call was made';
      }
      opts.runStore.emitEventRich({
        runId,
        category:  'dispatcher',
        kind:      'dispatcher.completed',
        name:      'dispatcher:completed',
        sessionId: input.sessionId,
        // 'delivered' / 'stop' are the agent's successful finish reasons;
        // map them to 'ok' for consumers. Everything else (error,
        // budget_exhausted, tool_loop) surfaces verbatim as the status.
        status:    (finishReason === 'delivered' || finishReason === 'stop') ? 'ok' : finishReason,
        durationMs: now() - startedAt,
        summary:   `finish=${finishReason} tokens=${perTurnWatcher.used()}`,
        payload: {
          finishReason,
          totalTokens:   perTurnWatcher.used(),
          durationMs:    now() - startedAt,
          dailySnapshot: finalSnapshot,
          perTurnBudgetHit: perTurnWatcher.hit(),
          perTurnReason: perTurnWatcher.reason(),
          invocationError: invocationError ? invocationError.slice(0, 200) : null,
        },
        visibility: 'system',
        source:     'daemon',
      });

      // ── 10: map result → DaemonAgentResult ────────────────────────────
      const runStatus =
        finishReason === 'stop'              ? 'completed' :
        finishReason === 'interrupted'       ? 'interrupted' :
        finishReason === 'budget_exhausted'  ? 'failed'    :
        finishReason === 'error'             ? 'failed'    :
        finishReason === 'tool_loop'         ? 'failed'    : 'completed';
      const durableVerification = computeTaskFinalization(
        {
          finishReason: finishReason === 'delivered' ? 'stop' : finishReason,
          toolCallTrace: result?.toolCallTrace,
          declaredStatus: declaredTaskStatus,
        },
        { approvalMode: approvalPolicy, now: now() },
      );
      const durableJobStatus = finishReason === 'interrupted'
        ? 'cancelled'
        : finishReason === 'stop' || finishReason === 'delivered'
          ? (durableVerification.status === 'completed' || durableVerification.status === 'completed_unverified'
            ? 'completed'
            : 'failed')
          : 'failed';
      const durableFinalization = {
        status: durableJobStatus,
        outcome: durableVerification.status,
        finishReason,
        evidence: durableVerification.evidence,
        jobCard: durableVerification.jobCard,
      } as const;
      opts.runStore.setStatus(runId, runStatus, { finishReason });

      // v4.13 Gap 4 — finalize the job-card through the SAME verify-
      // before-done gate the REPL uses (computeTaskFinalization): a
      // daemon task can no more complete on prose than a REPL one.
      // pending_verification lands first (crash honesty), then the
      // verdict + evidence + card in one UPDATE. Best-effort.
      if (opts.taskStore && taskId) {
        try {
          const presentation = mapTaskOutcomePresentation(taskOutcomeInputFromFinalization({
            finalization: durableVerification,
            trace: result?.toolCallTrace,
            finishReason: finishReason === 'delivered' ? 'stop' : finishReason,
            taskId: taskId ?? undefined,
          }));
          if (result) result.taskOutcome = presentation;
          opts.taskStore.setStatus(taskId, 'pending_verification');
          opts.taskStore.finalizeVerification(
            taskId,
            durableVerification.status,
            durableVerification.evidence,
            durableVerification.jobCard,
          );
          // v4.14 Pillar 5 Slice C — artifact_verified onto the run's stream.
          try {
            emitArtifactVerified(
              { runStore: opts.runStore as unknown as PillarEventSink['runStore'], runId },
              {
                verdict:  durableVerification.status,
                outcome:  durableVerification.outcome,
                handles:  durableVerification.evidence.handles?.length ?? 0,
                taskId:   taskId ?? undefined,
                presentation,
              },
            );
          } catch { /* telemetry must never break dispatch */ }
        } catch { /* card write must never break dispatch */ }
      }

      // v4.14 Pillar 5 Slice C — cost_updated: the run's token spend. The daemon
      // watcher tracks a single total (no in/out split), so report it as total.
      const spentTokens = perTurnWatcher.used();
      if (spentTokens > 0) {
        try {
          emitCostUpdated(
            { runStore: opts.runStore as unknown as PillarEventSink['runStore'], runId },
            { inputTokens: 0, outputTokens: 0, totalTokens: spentTokens },
          );
        } catch { /* telemetry must never break dispatch */ }
      }

      return {
        runId,
        finishReason,
        totalTokens: perTurnWatcher.used() > 0 ? perTurnWatcher.used() : undefined,
        error: invocationError ?? (perTurnWatcher.hit() ? perTurnWatcher.reason() ?? undefined : undefined),
        finalization: durableFinalization,
        ...(finalReply ? { finalContent: finalReply } : {}),
      };
    },
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────

function messageFromDurableRecord(record: MessageRecord): Message {
  if (record.role === 'assistant') {
    return {
      role: 'assistant',
      content: record.content,
      ...(record.toolCalls ? { toolCalls: record.toolCalls } : {}),
    };
  }
  if (record.role === 'tool') {
    return { role: 'tool', content: record.content, toolCallId: record.toolCallId ?? '' };
  }
  if (record.role === 'system') return { role: 'system', content: record.content };
  return { role: 'user', content: record.content };
}

function loadDurableHistory(
  store: SessionStore | undefined,
  input: DaemonAgentInput,
): { messages: Message[]; resumePendingToolCallIds: string[] } {
  if (!store) return { messages: buildInitialHistory(input), resumePendingToolCallIds: [] };
  const records = store.getMessages(input.sessionId);
  if (input.conversationAnchorTriggerEventId !== undefined) {
    const anchor = records.find((record) =>
      record.role === 'user' && record.turnNumber === input.conversationAnchorTriggerEventId,
    );
    if (!anchor) throw new Error('Retry durable conversation anchor not found');
    if (anchor.content !== input.initialMessage) {
      throw new Error('Retry durable conversation anchor does not match the admitted request');
    }
    const checkpointRecords = records.filter((record) =>
      record.role !== 'user' && record.turnNumber === input.triggerEventId,
    );
    const history = records
      .filter((record) => !(record.role !== 'user' && record.turnNumber === input.triggerEventId))
      .map(messageFromDurableRecord);
    const currentTurnStart = history.length;
    history.push({ role: 'user', content: input.initialMessage });
    history.push(...checkpointRecords.map(messageFromDurableRecord));
    return {
      messages: history,
      resumePendingToolCallIds: unansweredTailToolCallIds(history.slice(currentTurnStart)),
    };
  }
  const history = records.map(messageFromDurableRecord);
  let currentTurnStart = records.findIndex((record) =>
    record.role === 'user' && record.turnNumber === input.triggerEventId,
  );
  if (currentTurnStart < 0) {
    const last = history[history.length - 1];
    if (last?.role !== 'user' || last.content !== input.initialMessage) {
      history.push({ role: 'user', content: input.initialMessage });
    }
    currentTurnStart = history.length - 1;
  }
  const messages = history.length > 0 ? history : buildInitialHistory(input);
  return {
    messages,
    resumePendingToolCallIds: unansweredTailToolCallIds(messages.slice(currentTurnStart)),
  };
}

function unansweredTailToolCallIds(turnMessages: readonly Message[]): string[] {
  const answered = new Set(turnMessages.flatMap((message) =>
    message.role === 'tool' && message.toolCallId ? [message.toolCallId] : [],
  ));
  let pendingBatch: { index: number; ids: string[] } | null = null;
  for (let index = 0; index < turnMessages.length; index += 1) {
    const message = turnMessages[index];
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    const ids = message.toolCalls.map((call) => call.id).filter((id) => !answered.has(id));
    if (ids.length > 0) {
      if (pendingBatch) throw new Error('Durable turn contains more than one unanswered tool-call batch');
      pendingBatch = { index, ids };
    }
  }
  if (!pendingBatch) return [];
  if (turnMessages.slice(pendingBatch.index + 1).some((message) => message.role === 'assistant' || message.role === 'user')) {
    throw new Error('Durable unanswered tool-call batch is not the active turn tail');
  }
  return pendingBatch.ids;
}

function persistDurableConversationCheckpoint(
  store: SessionStore | undefined,
  input: DaemonAgentInput,
  messages: readonly Message[],
  deferFinalAssistant = false,
): void {
  if (!store) return;
  if (!store.getSession(input.sessionId)) throw new Error('Durable checkpoint session not found');
  let userIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' && message.content === input.initialMessage) {
      userIndex = index;
      break;
    }
  }
  if (userIndex < 0) throw new Error('Durable checkpoint user anchor not found');
  const turnMessages = messages.slice(userIndex);
  const finalMessage = turnMessages[turnMessages.length - 1];
  const projectedMessages = deferFinalAssistant
    && finalMessage?.role === 'assistant'
    && !finalMessage.toolCalls?.length
      ? turnMessages.slice(0, -1)
      : turnMessages;
  store.replaceTurnMessages(
    input.sessionId,
    input.triggerEventId,
    projectedMessages.map((message) => ({
      role: message.role,
      content: message.content,
      ...('toolCalls' in message && message.toolCalls ? { toolCalls: message.toolCalls } : {}),
      ...(message.role === 'tool' ? { toolCallId: message.toolCallId } : {}),
    })),
    input.conversationAnchorTriggerEventId === undefined
      ? undefined
      : { userAnchorTurnNumber: input.conversationAnchorTriggerEventId },
  );
}

function projectDurableAssistantReply(
  runStore: RunStore,
  input: DaemonAgentInput,
  runId: number,
  finalReply: string,
): void {
  if (!finalReply.trim()) return;
  try {
    if (runStore.listEvents(runId).some(event => event.name === 'assistant_stream')) {
      runStore.emitEventRich({ runId, category: 'assistant', kind: 'assistant.reset', name: 'assistant_reset',
        sessionId: input.sessionId, payload: {}, visibility: 'user', source: 'daemon' });
    }
    for (const text of assistantReplyEventChunks(finalReply)) {
      runStore.emitEventRich({
        runId,
        category: 'assistant',
        kind: 'assistant.message',
        name: 'assistant_message',
        sessionId: input.sessionId,
        payload: { text },
        visibility: 'user',
        source: 'daemon',
      });
    }
  } catch { /* projection faults must never rewrite canonical Job truth */ }
}

function childEvidenceHandles(evidence: unknown): unknown[] {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return [];
  const handles = (evidence as { handles?: unknown }).handles;
  return Array.isArray(handles) ? handles : [];
}

function recordRequiredChildResult(
  engine: JobEngine,
  handle: DurableJobHandle,
  finalization: DurableJobDisposition,
): void {
  if (!engine.getJob(handle.jobId)?.automationOccurrenceId) return;
  const contract = engine.getChildContract(handle.jobId);
  if (!contract || contract.resultAttemptId !== null) return;
  const outcome = String(finalization.outcome ?? finalization.status);
  const result = engine.recordChildResult({
    childJobId: handle.jobId,
    attemptId: handle.attemptId,
    generation: handle.generation,
    fenceToken: handle.fenceToken,
    status: finalization.status === 'completed'
      ? 'completed'
      : outcome.includes('unknown') ? 'unknown' : finalization.status,
    evidence: finalization.evidence,
    evidenceHandles: childEvidenceHandles(finalization.evidence),
    producer: 'daemon-child-settlement',
    idempotencyKey: `child-result:${handle.attemptId}:${handle.generation}`,
  });
  if (!result.applied && !result.duplicate) {
    throw new Error(`Required child result could not be recorded: ${result.conflict ?? 'conflict'}`);
  }
}

function reconcileRequiredChildren(
  engine: JobEngine,
  handle: DurableJobHandle,
  result: DaemonAgentResult,
): DaemonAgentResult {
  const required = engine.listChildContracts(handle.jobId).filter((contract) => contract.required);
  const events = engine.listEvents(handle.jobId);
  const requested = new Set(events
    .filter((event) => event.type === 'automation.child_requested')
    .map((event) => event.payload?.triggerEventId)
    .filter((id): id is number => typeof id === 'number'));
  const admitted = new Set(events
    .filter((event) => event.type === 'automation.child_admitted')
    .map((event) => event.payload?.triggerEventId)
    .filter((id): id is number => typeof id === 'number'));
  const pendingTriggerIds = [...requested].filter((id) => !admitted.has(id));
  const children = required.map((contract) => {
    const child = engine.getJob(contract.childJobId);
    return {
      childJobId: contract.childJobId,
      resultAttemptId: contract.resultAttemptId,
      resultStatus: contract.resultStatus,
      jobStatus: child?.status ?? 'missing',
      terminalOutcome: child?.terminalOutcome ?? null,
      evidenceHandles: contract.evidenceHandles,
    };
  });
  const unacceptable = children.filter((child) =>
    child.resultAttemptId === null
    || child.resultStatus !== 'completed'
    || child.jobStatus !== 'completed');
  if (unacceptable.length === 0 && pendingTriggerIds.length === 0) return result;

  const outcome = unacceptable.some((child) => child.terminalOutcome === 'verification_failed')
    ? 'required_child_verification_failed'
    : pendingTriggerIds.length > 0 || unacceptable.some((child) => child.resultAttemptId === null)
      ? 'required_child_unsettled'
      : 'required_child_failed';
  const summary = unacceptable.length > 0
    ? unacceptable.map((child) => `${child.childJobId}: ${child.terminalOutcome ?? child.resultStatus ?? child.jobStatus}`).join('; ')
    : `trigger ${pendingTriggerIds.join(', ')} did not settle`;
  engine.appendJobEvent({
    jobId: handle.jobId,
    attemptId: handle.attemptId,
    generation: handle.generation,
    type: 'job.required_child_contradiction',
    payload: { outcome, requiredChildren: children, pendingTriggerIds },
    producer: 'daemon-finalization',
    idempotencyKey: `required-child-contradiction:${handle.attemptId}:${handle.generation}`,
  });
  return {
    ...result,
    finishReason: 'error',
    error: `Required child execution did not complete successfully: ${summary}`,
    finalContent: `The requested Automation did not complete successfully. ${summary}. Any completed setup or cleanup remains recorded separately in Activity.`,
    finalization: {
      status: 'failed',
      outcome,
      finishReason: outcome,
      evidence: {
        requiredChildren: children,
        pendingTriggerIds,
        priorEvidence: result.finalization?.evidence ?? null,
      },
    },
  };
}

function durableConversationError(error: string): string {
  return operatorStatusMessage(error, 'Execution failed before a durable result was available.');
}

function persistDurableAssistantReply(
  store: SessionStore | undefined,
  input: DaemonAgentInput,
  finalReply: string,
  invocationError: string | null,
): void {
  if (!store) return;
  try {
    if (!store.getSession(input.sessionId)) return;
    const existing = store.getMessages(input.sessionId).some((message) =>
      message.role === 'assistant' && message.turnNumber === input.triggerEventId,
    );
    if (existing) return;
    const content = finalReply.trim()
      ? finalReply
      : invocationError
        ? `⚠ ${durableConversationError(invocationError)}`
        : '';
    if (!content) return;
    store.appendMessage(input.sessionId, {
      role: 'assistant', content, turnNumber: input.triggerEventId,
    });
  } catch {
    // Conversation projection must not rewrite Job/Attempt truth.
  }
}

async function invokeDurableDaemon(
  input: DaemonAgentInput,
  opts: CreateRealAgentRunnerOptions & { jobEngine: JobEngine },
  jobControls: JobControlAuthority,
): Promise<DaemonAgentResult> {
  const log = opts.log ?? (() => { /* silent */ });
  const now = opts.now ?? Date.now;
  let activeHandle: DurableJobHandle | null = null;
  let projectedResult: DaemonAgentResult | null = null;
  let artifactCandidates: readonly TraceEntryLike[] = [];
  const automationApprovalContinuations = createAutomationApprovalContinuationAuthority({
    db: opts.db,
    jobEngine: opts.jobEngine,
  });
  const admission = input.admission
    ? { existing: { ...input.admission, reused: true }, source: 'daemon' } as const
    : input.resume?.taskId && opts.jobEngine.getJob(input.resume.taskId)
      ? (() => {
        const prior = opts.jobEngine.listAttempts(input.resume!.taskId)
          .find((attempt) => attempt.rowId === input.resume!.ofRunId);
        if (!prior) throw new Error(`Durable recovery Attempt not found for run ${input.resume!.ofRunId}`);
        return {
          recovery: {
            jobId: input.resume!.taskId,
            recoveryOfAttemptId: prior.id,
            instanceId: input.instanceId,
            triggerReason: 'resume',
            eventIdempotencyKey: `attempt-resume:${input.triggerEventId}`,
            producer: 'daemon',
          },
          source: 'daemon',
        } as const;
      })()
      : {
        entryPoint: 'daemon',
        source: input.triggerContext.source,
        sessionId: input.sessionId,
        workspaceId: process.cwd(),
        instanceId: input.instanceId,
        idempotencyNamespace: `trigger:${input.triggerContext.source}:${input.triggerContext.triggerId}`,
        idempotencyKey: String(input.triggerEventId),
        goal: input.initialMessage,
        title: input.initialMessage,
        triggerEventId: input.triggerEventId,
      };

  const projectDelivery = (state: 'completed' | 'failed' | 'unknown', detail?: string): void => {
    if (!input.automationOccurrenceId) return;
    try {
      const row = opts.db.prepare('SELECT detail_json FROM automation_occurrences WHERE occurrence_id = ?')
        .get(input.automationOccurrenceId) as { detail_json: string } | undefined;
      if (!row) return;
      let current: Record<string, unknown> = {};
      try { current = JSON.parse(row.detail_json) as Record<string, unknown>; } catch { /* replace malformed projection */ }
      opts.db.prepare('UPDATE automation_occurrences SET detail_json = ?,updated_at = ? WHERE occurrence_id = ?')
        .run(JSON.stringify({
          ...current,
          delivery: {
            state,
            ...(detail ? { detail: detail.slice(0, 300) } : {}),
            updatedAt: now(),
          },
        }), now(), input.automationOccurrenceId);
    } catch { /* delivery history is a projection and cannot rewrite Job truth */ }
  };

  const deliverAutomationResult = async (
    handle: DurableJobHandle,
    work: DaemonAgentResult,
  ): Promise<DaemonAgentResult> => {
    const spec = input.automationDeliverySpec;
    const occurrenceId = input.automationOccurrenceId;
    if (!spec || !occurrenceId) return work;
    const succeeded = work.finishReason === 'stop' || work.finishReason === 'delivered';
    const shouldDeliver = spec.mode === 'always'
      || (spec.mode === 'on_success' && succeeded)
      || (spec.mode === 'on_failure' && !succeeded);
    if (!shouldDeliver) return work;
    const executeDelivery = opts.agentBuilder.executeAutomationDelivery;
    if (!executeDelivery) {
      projectDelivery('failed', 'Durable automation delivery executor is unavailable');
      return work;
    }
    const fallback = buildDaemonApprovalCallbacks({
      policy: DEFAULT_DAEMON_APPROVAL_POLICY,
      runStore: opts.runStore,
      runId: handle.runId,
      log: (level, message) => log(level, message),
    });
    const approvalCallbacks = opts.approvalCallbacksFactory?.({
      policy: DEFAULT_DAEMON_APPROVAL_POLICY,
      runId: handle.runId,
      admission: {
        jobId: handle.jobId, attemptId: handle.attemptId, runId: handle.runId,
        generation: handle.generation, fenceToken: handle.fenceToken,
      },
      signal: handle.signal,
      fallback,
    }) ?? fallback;
    try {
      const result = await executeDelivery({
        spec,
        occurrenceId,
        content: work.finalContent ?? work.error ?? (succeeded ? 'Automation completed.' : 'Automation failed.'),
        approvalMode: input.automationApprovalMode ?? 'policy',
        approvalCallbacks,
        signal: handle.signal,
        onToolCall: (call, phase, result2) => emitToolEvent(
          opts.runStore, handle.runId, input.sessionId, call, phase, result2, now(), now,
        ),
      });
      const unresolved = opts.jobEngine.listEffectsRequiringReconciliation(handle.jobId);
      if (unresolved.length > 0) projectDelivery('unknown', 'Delivery outcome requires reconciliation');
      else if (result.error) projectDelivery('failed', result.error);
      else projectDelivery('completed');
    } catch (error) {
      const unresolved = opts.jobEngine.listEffectsRequiringReconciliation(handle.jobId);
      if (unresolved.length > 0) {
        projectDelivery('unknown', 'Delivery outcome requires reconciliation');
        throw error;
      }
      projectDelivery('failed', error instanceof Error ? error.message : String(error));
    }
    return work;
  };

  try {
    const execution = await executeDurableJob({
      engine: opts.jobEngine,
      lifecycleScope: opts.lifecycleScope,
      ownerId: input.instanceId,
      leaseTtlMs: 60_000,
      admission,
      controlAuthority: jobControls,
      ...(opts.detachJobsOnDispose || input.automationScriptSpec ? {
        detachOnDispose: (handle: DurableJobHandle) => {
          if (opts.detachJobsOnDispose) return true;
          if (!automationApprovalContinuations.hasPendingForAttempt(
            handle.jobId,
            handle.attemptId,
            handle.generation,
          )) return false;
          automationApprovalContinuations.releaseForHost(
            handle.jobId,
            handle.attemptId,
            handle.generation,
            input.instanceId,
          );
          return true;
        },
      } : {}),
      initialInput: {
        sessionId: input.sessionId,
        source: input.triggerContext.source,
        kind: 'message',
        content: input.initialMessage,
        idempotencyNamespace: `daemon-input:${input.triggerContext.triggerId}`,
        idempotencyKey: String(input.triggerEventId),
      },
      execute: async (handle) => {
        activeHandle = handle;
        if (input.externalCodingRecovery) {
          const recover = opts.agentBuilder.recoverExternalCoding;
          if (!recover) throw new Error('External coding recovery authority is unavailable');
          const recovered = await recover({
            engine: opts.jobEngine,
            handle,
            codingSessionId: input.externalCodingRecovery.codingSessionId,
            recoveryOfAttemptId: input.externalCodingRecovery.recoveryOfAttemptId,
          });
          projectedResult = {
            runId: handle.runId,
            finishReason: recovered.finalization.status === 'completed' ? 'stop'
              : recovered.finalization.status === 'cancelled' ? 'interrupted' : 'error',
            ...(recovered.finalization.status === 'failed' || recovered.finalization.status === 'unknown'
              ? { error: recovered.finalization.finishReason }
              : {}),
            finalization: recovered.finalization,
          };
          return projectedResult;
        }
        if (input.automationScriptSpec) {
          const executeScript = opts.agentBuilder.executeAutomationScript;
          if (!executeScript) throw new Error('Typed automation ScriptSpec executor is unavailable');
          const fallback = buildDaemonApprovalCallbacks({
            policy: DEFAULT_DAEMON_APPROVAL_POLICY,
            runStore: opts.runStore,
            runId: handle.runId,
            log: (level, message) => log(level, message),
          });
          const approvalCallbacks = opts.approvalCallbacksFactory?.({
            policy: DEFAULT_DAEMON_APPROVAL_POLICY,
            runId: handle.runId,
            admission: {
              jobId: handle.jobId, attemptId: handle.attemptId, runId: handle.runId,
              generation: handle.generation, fenceToken: handle.fenceToken,
            },
            signal: handle.signal,
            fallback,
          }) ?? fallback;
          const results = await executeScript({
            spec: input.automationScriptSpec,
            approvalMode: input.automationApprovalMode ?? 'policy',
            approvalCallbacks,
            signal: handle.signal,
            onToolCall: (call, phase, result) => emitToolEvent(
              opts.runStore, handle.runId, input.sessionId, call, phase, result, now(), now,
            ),
          });
          const steps = results.map((result) => ({
            tool: result.name,
            status: result.error ? 'failed' : 'completed',
            ...(result.error ? { error: result.error.slice(0, 500) } : {}),
          }));
          const failed = steps.find((step) => step.status === 'failed');
          projectedResult = {
            runId: handle.runId,
            finishReason: failed ? 'error' : 'stop',
            ...(failed ? { error: failed.error ?? `${failed.tool} failed` } : {}),
            finalContent: failed
              ? `Automation stopped after ${steps.length} scripted step${steps.length === 1 ? '' : 's'}.`
              : `Automation completed ${steps.length} scripted step${steps.length === 1 ? '' : 's'}.`,
            finalization: failed ? {
              status: 'failed', outcome: 'failed', finishReason: 'script_step_failed', evidence: { steps },
            } : {
              status: 'completed', outcome: 'verified', finishReason: 'stop', evidence: { scriptSpecVersion: 1, steps },
            },
          };
          return deliverAutomationResult(handle, projectedResult);
        }
        const workerAssignment = opts.jobEngine.worker.getWorkerAssignmentForChild(handle.jobId);
        if (workerAssignment) {
          if (input.workerAssignmentId && input.workerAssignmentId !== workerAssignment.assignmentId) {
            throw new Error('Durable Worker trigger does not match the child Job assignment');
          }
          const resolveProvider = opts.agentBuilder.resolveReadOnlyWorkerProvider;
          if (!resolveProvider) throw new Error('Read-only repository Worker provider resolver is unavailable');
          const worker = await executeReadOnlyRepositoryWorker({
            engine: opts.jobEngine,
            handle,
            assignmentId: workerAssignment.assignmentId,
            resolveProvider,
          });
          projectedResult = {
            runId: handle.runId,
            finishReason: worker.finalization.status === 'failed' ? 'error' : 'stop',
            totalTokens: worker.totalTokens,
            ...(worker.finalization.status === 'failed' ? { error: worker.workerResult.summary } : {}),
            finalization: worker.finalization,
          };
          currentProviderAttemptLedger()?.reconcileJobLinkage({
            taskId: handle.jobId,
            runId: handle.runId,
            jobId: handle.jobId,
            attemptId: handle.attemptId,
            attemptGeneration: handle.generation,
          });
          return projectedResult;
        }
        const projectedRunStore: RunStore = {
          ...opts.runStore,
          create: () => handle.runId,
          setStatus: () => { /* JobEngine owns the canonical Attempt row. */ },
        };
        const projectedRunner = createRealAgentRunner({
          ...opts,
          runStore: projectedRunStore,
          jobEngine: undefined,
          taskStore: undefined,
          artifactStore: undefined,
          artifactCandidateSink: (entries) => { artifactCandidates = entries; },
          deferAssistantProjection: true,
          conversationExecutionMode: readConversationExecution(opts.jobEngine, handle.jobId) ?? 'work',
          jobControlAuthority: jobControls,
          executionSignal: handle.signal,
          agentBuilder: (builderInput) => opts.agentBuilder({
            ...builderInput,
            abortSignal: AbortSignal.any([builderInput.abortSignal, handle.signal]),
          }),
        });
        projectedResult = await projectedRunner.invoke({
          ...input,
          admission: {
            jobId: handle.jobId,
            attemptId: handle.attemptId,
            runId: handle.runId,
            generation: handle.generation,
            fenceToken: handle.fenceToken,
          },
        });
        const durableStatus = opts.jobEngine.getJob(handle.jobId)?.status;
        if (durableStatus === 'cancelling' || durableStatus === 'cancelled') {
          projectedResult = {
            ...projectedResult,
            finishReason: 'interrupted',
            error: 'cancelled',
            finalization: {
              status: 'cancelled',
              outcome: 'cancelled',
              finishReason: 'interrupted',
              evidence: { cancelled: true },
            },
          };
        }
        currentProviderAttemptLedger()?.reconcileJobLinkage({
          taskId: handle.jobId,
          runId: handle.runId,
          jobId: handle.jobId,
          attemptId: handle.attemptId,
          attemptGeneration: handle.generation,
        });
        return deliverAutomationResult(handle, projectedResult);
      },
      finalize: (result, handle) => {
        const initial = result.finalization ?? {
          status: result.finishReason === 'interrupted' ? 'cancelled' as const : 'failed' as const,
          outcome: result.finishReason === 'interrupted' ? 'cancelled' : 'failed',
          finishReason: result.finishReason,
          evidence: { error: result.error ?? null },
        };
        const reconciled = reconcileRequiredChildren(opts.jobEngine, handle, { ...result, finalization: initial });
        Object.assign(result, reconciled);
        projectedResult = reconciled;
        return reconciled.finalization!;
      },
      beforeSettlement: (disposition, handle) => recordRequiredChildResult(opts.jobEngine, handle, disposition),
    });
    if (activeHandle && opts.artifactStore && artifactCandidates.length > 0) {
      registerArtifacts(
        opts,
        artifactCandidates,
        input.sessionId,
        execution.value.runId,
        activeHandle.jobId,
      );
    }
    projectDurableAssistantReply(opts.runStore, input, execution.value.runId, execution.value.finalContent ?? '');
    persistDurableAssistantReply(
      opts.sessionStore,
      input,
      execution.value.finalContent ?? '',
      execution.value.error ?? null,
    );
    return execution.value;
  } catch (error) {
    if (error instanceof DurableJobHostDetachedError) throw error;
    const identity = activeHandle;
    const job = identity ? opts.jobEngine.getJob(identity.jobId) : null;
    if (projectedResult && (job?.status === 'paused' || job?.status === 'cancelled')) {
      return projectedResult;
    }
    return {
      runId: identity?.runId ?? input.admission?.runId ?? 0,
      finishReason: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function registerArtifacts(
  opts: Pick<CreateRealAgentRunnerOptions, 'artifactStore' | 'taskStore'>,
  entries: readonly TraceEntryLike[],
  sessionId: string,
  runId: number,
  taskId: string | null,
): void {
  if (!opts.artifactStore) return;
  for (const entry of entries) {
    try {
      const artifact = captureArtifactFromTrace(entry);
      if (!artifact) continue;
      const artifactId = opts.artifactStore.create({
        path: artifact.path,
        kind: artifact.kind,
        tool: entry.name,
        action: artifact.action,
        sessionId,
        runId,
         taskId,
         bytes: artifact.bytes,
         preview: artifact.preview,
       });
      if (taskId && opts.taskStore) opts.taskStore.appendArtifactId(taskId, artifactId);
    } catch { /* artifact projection must never rewrite durable Job truth */ }
  }
}

/** Exact Workbench/session binding captured before Job admission. This is read
 * from the immutable trigger event, never from mutable browser state. */
export function readTriggerEventModelBinding(db: Db, triggerEventId: number): {
  reasoningEffort?: import('../../../../providers/v4/reasoningSelection').ReasoningEffort | null;
  provider: string;
  managedAccountId?: string;
  managedPaymentId?: string;
  model: string;
} | null {
  try {
    const row = db.prepare('SELECT payload_json FROM trigger_events WHERE id = ?')
      .get(triggerEventId) as { payload_json: string } | undefined;
    if (!row) return null;
    const payload = JSON.parse(row.payload_json) as { model_binding?: unknown };
    const binding = payload.model_binding && typeof payload.model_binding === 'object'
      ? payload.model_binding as Record<string, unknown>
      : null;
    const provider = typeof binding?.provider === 'string' ? binding.provider.trim() : '';
    const model = typeof binding?.model === 'string' ? binding.model.trim() : '';
    return provider && model ? {
      provider, model,
      ...(provider === 'aiden-managed' && typeof binding?.managedAccountId === 'string' ? { managedAccountId: binding.managedAccountId } : {}),
      ...(provider === 'aiden-managed' && typeof binding?.managedPaymentId === 'string' ? { managedPaymentId: binding.managedPaymentId } : {}),
      ...(binding?.reasoningEffort !== undefined ? { reasoningEffort: binding.reasoningEffort as import('../../../../providers/v4/reasoningSelection').ReasoningEffort | null } : {}),
    } : null;
  } catch {
    return null;
  }
}

/** Read the trigger spec row + extract Phase 7 spec fields. */
function readTriggerSpec(db: Db, triggerId: string): {
  provider?:        string;
  model?:           string;
  daemonApproval?:  string;
  maxTokensPerFire?: number;
} | null {
  try {
    const row = db.prepare(
      `SELECT spec_json FROM triggers WHERE id = ?`,
    ).get(triggerId) as { spec_json: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.spec_json) as Record<string, unknown>;
    return {
      provider:         typeof parsed.provider         === 'string' ? parsed.provider         : undefined,
      model:            typeof parsed.model            === 'string' ? parsed.model            : undefined,
      daemonApproval:   typeof parsed.daemonApproval   === 'string' ? parsed.daemonApproval   : undefined,
      maxTokensPerFire: typeof parsed.maxTokensPerFire === 'number' ? parsed.maxTokensPerFire : undefined,
    };
  } catch { return null; }
}

/** Read AIDEN_DAEMON_DAILY_BUDGET, parse as positive integer; null otherwise. */
function readDailyBudgetFromEnv(): number | null {
  const raw = process.env[ENV_DAILY_BUDGET];
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Major-events run_event emitter for tool calls. Truncated payload. */
function emitToolEvent(
  runStore:  RunStore,
  runId:     number,
  sessionId: string,
  call:      ToolCallRequest,
  phase:     'before' | 'after',
  result:    ToolCallResult | undefined,
  startedAt: number,
  now:       () => number,
): void {
  try {
    // v4.10 Slice 10.2b — emit through emitEventRich with the shared
    // categoriser. tool_call_started and tool_call_completed share
    // toolCallId so consumers can pair them.
    if (phase === 'before') {
      const argsSummary = safeShortJson(call.arguments, 200);
      const tags = categorizeEvent('tool_call_started');
      runStore.emitEventRich({
        runId,
        category:  tags.category,
        kind:      tags.kind,
        name:      'tool_call_started',
        sessionId,
        toolCallId: call.id ?? null,
        status:    'started',
        summary:   call.name,
        payload: {
          toolName: call.name,
          args:     argsSummary,
          ts:       now(),
        },
        visibility: 'system',
        source:     'daemon',
      });
      return;
    }
    const tags = categorizeEvent('tool_call_completed');
    runStore.emitEventRich({
      runId,
      category:  tags.category,
      kind:      tags.kind,
      name:      'tool_call_completed',
      sessionId,
      toolCallId: call.id ?? null,
      status:    result?.error ? 'failed' : 'ok',
      durationMs: now() - startedAt,
      summary:   `${call.name}${result?.error ? ' (failed)' : ''}`,
      payload: {
        toolName:  call.name,
        error:     result?.error ?? null,
        hasResult: result?.result !== undefined && result?.result !== null,
        durationMs: now() - startedAt,
      },
      visibility: 'system',
      source:     'daemon',
    });
  } catch { /* never let observability crash the agent loop */ }
}

function safeShortJson(value: unknown, maxBytes: number): string {
  try {
    const s = JSON.stringify(value);
    return s.length > maxBytes ? s.slice(0, maxBytes) + '…' : s;
  } catch {
    return String(value).slice(0, maxBytes);
  }
}

/**
 * Pull the total-tokens count off an AidenAgentResult. The agent
 * exposes per-turn token usage via its result's `usage` field
 * (mirrors provider conventions). Falls back to 0 when missing.
 */
function extractTokens(result: AidenAgentResult | null): number {
  if (!result) return 0;
  const totalUsage = (result as Partial<AidenAgentResult>).totalUsage;
  if (totalUsage) return totalUsage.inputTokens + totalUsage.outputTokens;
  // Compatibility for injected runners that still expose the earlier shape.
  const legacy = result as unknown as { usage?: { totalTokens?: number; total?: number } };
  return legacy.usage?.totalTokens ?? legacy.usage?.total ?? 0;
}

function extractLedgerTokens(runId: number): number | null {
  const ledger = currentProviderAttemptLedger();
  if (!ledger) return null;
  const records = ledger.query({ runId: String(runId) });
  if (records.length === 0) return null;
  return records.reduce((total, record) => total
    + (record.providerInputTokens ?? record.estimatedInputTokens ?? 0)
    + (record.providerOutputTokens ?? record.estimatedOutputTokens ?? 0), 0);
}

/**
 * Map the agent's finishReason + invocation outcome → the
 * DaemonAgentResult finishReason vocab the dispatcher expects.
 */
function pickFinishReason(
  result:           AidenAgentResult | null,
  invocationError:  string | null,
  perTurnHit:       boolean,
): DaemonAgentResult['finishReason'] {
  if (invocationError) return 'error';
  if (perTurnHit)      return 'budget_exhausted';
  if (!result)         return 'error';
  const fr = (result as unknown as { finishReason?: string }).finishReason;
  if (fr === 'stop')             return 'stop';
  if (fr === 'tool_loop')        return 'tool_loop';
  if (fr === 'budget_exhausted') return 'budget_exhausted';
  if (fr === 'error')            return 'error';
  if (fr === 'interrupted')      return 'interrupted';
  // Unknown completion truth cannot be promoted to success. A future finish
  // reason must be mapped explicitly before it can complete durable work.
  return 'error';
}

/**
 * v4.5 Phase 7 — retry decision matrix.
 *
 * Maps a failure category to whether the dispatcher should re-queue
 * the event (with backoff cooldown) OR move it to dead_letter
 * immediately. Conservative `other` defaults to dead_letter so
 * unknowns surface instead of thrashing budget.
 */
import type { FailureCategory } from '../../failureClassifier';

export const RETRY_DECISION: Readonly<Record<FailureCategory, 'retry' | 'dead_letter'>> = Object.freeze({
  // Transient — retry with backoff
  timeout:                 'retry',
  network:                 'retry',
  rate_limit:              'retry',
  dependency_missing:      'retry',
  hallucination:           'retry',
  stale_ref:               'retry',
  // Permanent — dead-letter immediately
  auth:                    'dead_letter',
  permission:              'dead_letter',
  sandbox_violation:       'dead_letter',
  manual_blocker:          'dead_letter',
  trigger_misconfigured:   'dead_letter',
  trigger_quota:           'dead_letter',
  trigger_dead_lettered:   'dead_letter',
  invalid_input:           'dead_letter',
  not_found:               'dead_letter',
  other:                   'dead_letter',
});

/**
 * Compute the cooldown to wait before re-claiming a transient
 * failure. Formula: `min(2^attempts * 1000, 60000)` ms.
 * Exposed as a pure function so tests can assert the schedule:
 *
 *   attempts=1 → 2_000 ms
 *   attempts=2 → 4_000 ms
 *   attempts=3 → 8_000 ms
 *   attempts=6 → 60_000 ms (capped)
 */
export function computeRetryCooldownMs(attempts: number): number {
  const expo = Math.pow(2, Math.max(1, attempts)) * 1000;
  return Math.min(expo, 60_000);
}
