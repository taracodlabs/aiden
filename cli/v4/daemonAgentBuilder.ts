/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * cli/v4/daemonAgentBuilder.ts — v4.5 Phase 7b.
 *
 * Builds the `AgentBuilder` closure the daemon dispatcher uses to
 * construct a fresh AidenAgent per claimed trigger event. Captures
 * the REPL's already-initialized provider resolver, tool registry,
 * auxiliary client, prompt builder, and memory manager — REPL and
 * daemon turns share these instances per Q-P7b-2(a). State that
 * MUST stay isolated (memoryDirty Set, cachedSystemPrompt) lives
 * on AidenAgent instances, and the closure creates a fresh agent
 * every time the dispatcher invokes it.
 *
 * Scope cuts deliberately deferred (per Phase 7b audit greenlight):
 *   - skillTeacher / skillMiner are NOT wired into daemon-mode agents.
 *     PlannerGuard uses the configured runtime policy so every entry point
 *     retains the same canonical self-awareness tools.
 *   - REPL-only spinner hooks (onMemoryRefreshStart/onPromptBuilt/
 *     onProviderRequestStart) are omitted; daemon has no display
 *     surface.
 *   - skillTeacherCallbacks.promptUser is omitted; daemon has no
 *     operator to ask.
 *
 * Strategy B (closure capture) — chosen over Strategy A (full
 * factory refactor) to keep the REPL's existing agent construction
 * untouched. The risk of regression in the REPL path is minimised
 * because we don't rewrite ANY of the REPL's setup — the daemon
 * closure just constructs a SECOND lightweight agent on demand
 * from the same building blocks.
 */

import type { AgentBuilder } from '../../core/v4/daemon/dispatcher';
import { AidenAgent } from '../../core/v4/aidenAgent';
import type { AidenAgentOptions, ToolExecutor } from '../../core/v4/aidenAgent';
import type { ToolContext, ToolRegistry } from '../../core/v4/toolRegistry';
import type { RuntimeResolver } from '../../providers/v4/runtimeResolver';
import type { ProviderAdapter, ToolCallRequest } from '../../providers/v4/types';
import type { AuxiliaryClient } from '../../core/v4/auxiliaryClient';
import type { PromptBuilder, PromptBuilderOptions } from '../../core/v4/promptBuilder';
import type { MemoryManager } from '../../core/v4/memoryManager';
import { ApprovalEngine } from '../../moat/approvalEngine';
import { HonestyEnforcement, type HonestyMode } from '../../moat/honestyEnforcement';
import type { AidenPaths } from '../../core/v4/paths';
import { currentJobExecutionContext } from '../../core/v4/daemon/jobExecutionContext';
import { createAutomationApprovalContinuationRuntime } from '../../core/v4/automation/approvalContinuation';
import { validateScriptSpec } from '../../core/v4/automation/scriptSpec';
import { PlannerGuard, type PlannerGuardMode } from '../../moat/plannerGuard';
import { applyWorkbenchTrust } from '../../core/v4/workbench/trustMode';
import type { AutonomyLevel } from '../../moat/autonomy';

// ── Public types ───────────────────────────────────────────────────────────

export interface BuildDaemonAgentBuilderInput {
  paths:                AidenPaths;
  /** Shared provider resolver — daemon hits the same rate-limit pool as REPL. */
  resolver:             RuntimeResolver;
  /** The current Workbench provider configuration, including compatible endpoint settings. */
  providerConfig?: Parameters<RuntimeResolver['resolve']>[0]['config'];
  /** Fallback adapter to use when daemon-resolved model resolution fails. */
  fallbackAdapter:      ProviderAdapter;
  toolRegistry:         ToolRegistry;
  toolExecutor:         ToolExecutor;
  /** Shared services used to build a per-turn executor with the daemon policy. */
  toolContext?:         ToolContext;
  auxiliaryClient:      AuxiliaryClient;
  promptBuilder:        PromptBuilder;
  /** Snapshot the REPL built; daemon-side overrides only providerId/modelId. */
  promptBuilderOptions: PromptBuilderOptions;
  memoryManager:        MemoryManager;
  resolveVerifiedFlag:  AidenAgentOptions['resolveVerifiedFlag'];
  resolveToolset:       AidenAgentOptions['resolveToolset'];
  resolveMutates:       AidenAgentOptions['resolveMutates'];
  /** v4.8.0 — resolves uiOnly flag for the dispatch-loop bypass. */
  resolveUiOnly?:       AidenAgentOptions['resolveUiOnly'];
  resolveToolInteraction?: AidenAgentOptions['resolveToolInteraction'];
  externalCodingRequirement?: AidenAgentOptions['externalCodingRequirement'];
  learningContextProvider?: AidenAgentOptions['learningContextProvider'];
  learningScopes?: AidenAgentOptions['learningScopes'];
  /** Use the same canonical self-awareness/tool-selection policy as the REPL. */
  plannerGuardMode?: PlannerGuardMode;
  workbenchTrustLevel?: () => AutonomyLevel;
  recoverExternalCoding?: AgentBuilder['recoverExternalCoding'];
  /**
   * v4.7.0 Phase 2.4 — honesty-mode plumbed in from the REPL's config
   * resolution at boot, so daemon turns honour the same setting the
   * user picked for interactive sessions. Defaults to 'enforce' if the
   * caller omits.
   */
  honestyMode?:         HonestyMode;
  /** Max turns ceiling (mirrors REPL cap). */
  maxTurns?:            number;
  /** Log sink for the per-turn stdout audit line (Q-P7b-4b). */
  log?:                 (msg: string) => void;
}

// ── Implementation ─────────────────────────────────────────────────────────

const DEFAULT_MAX_TURNS = 90;

/**
 * Returns the AgentBuilder the daemon dispatcher consumes. The
 * returned closure is invoked once per trigger event the
 * dispatcher claims; each call constructs a fresh AidenAgent with
 * daemon-flavored options.
 */
export function buildDaemonAgentBuilder(
  deps: BuildDaemonAgentBuilderInput,
): AgentBuilder {
  const log = deps.log ?? ((msg) => process.stderr.write(msg + '\n'));
  const maxTurns = deps.maxTurns ?? DEFAULT_MAX_TURNS;

  const builder: AgentBuilder = async (input) => {
    const turnStartMs = Date.now();
    const chatOnly = input.executionMode === 'chat';

    // Resolve a provider adapter for the chosen (provider, model)
    // pair. The resolver's resolve() returns an adapter wrapper;
    // the underlying connection pool is shared per Q-P7b-2(a).
    // If resolution fails (model not configured, OAuth expired),
    // fall back to the REPL's existing adapter so the daemon turn
    // still runs against SOMETHING usable.
    let adapter: ProviderAdapter;
    try {
      adapter = await deps.resolver.resolve({
        providerId: input.resolvedModel.provider,
        modelId:    input.resolvedModel.model,
        managedAccountId: input.managedAccountId,
        managedPaymentId: input.managedPaymentId,
        reasoningEffort: input.resolvedModel.reasoningEffort ?? null,
        ...(deps.providerConfig ? { config: deps.providerConfig } : {}),
        paths:      deps.paths,
      });
    } catch (error) {
      if (input.resolvedModel.provider === 'aiden-managed') throw error;
      if (chatOnly) throw new Error('The selected Chat model could not start. Check AI & Models and retry.');
      if (input.requireBoundProvider) throw new Error('The selected Work model could not start. Check AI & Models and retry.');
      adapter = deps.fallbackAdapter;
    }

    // Approval engine — fresh per turn so the session-scoped
    // allowlist doesn't bleed across daemon turns.
    const approvalEngine = new ApprovalEngine(input.approvalMode === 'always' ? 'manual' : 'smart');
    approvalEngine['callbacks'] = input.approvalCallbacks;
    if (deps.workbenchTrustLevel) {
      applyWorkbenchTrust(approvalEngine, currentJobExecutionContext(), deps.workbenchTrustLevel(), input.approvalMode);
    }
    const autonomyPolicy = approvalEngine.getAutonomyPolicy();
    const toolExecutor: ToolExecutor = chatOnly
      ? async (call) => ({ id: call.id, name: call.name, result: null, error: 'Choose Work to execute an action.' })
      : deps.toolContext
      ? deps.toolRegistry.buildExecutor({
          ...deps.toolContext,
          approvalEngine,
          ...(autonomyPolicy && deps.toolContext.policySnapshot ? {
            policySnapshot: {
              ...deps.toolContext.policySnapshot,
              trustLevel: autonomyPolicy.level,
              autonomyPolicy: JSON.stringify(autonomyPolicy),
            },
          } : {}),
        })
      : deps.toolExecutor;
    const plannerGuardMode = deps.plannerGuardMode ?? 'rule_based';
    const plannerGuard = chatOnly ? undefined : new PlannerGuard(
      deps.toolRegistry,
      plannerGuardMode,
      plannerGuardMode === 'llm_classified' ? adapter : undefined,
    );

    // Per-turn promptBuilderOptions — same snapshot the REPL uses,
    // only the providerId/modelId fields overridden to reflect the
    // daemon's resolved model. The MemoryManager is shared (read-
    // only access via loadSnapshot()), so memory-dirty propagation
    // is the REPL agent's concern; daemon agent reads a fresh
    // snapshot on each `runConversation` call and discards.
    const pbOpts: PromptBuilderOptions = {
      ...deps.promptBuilderOptions,
      providerId: input.resolvedModel.provider,
      modelId:    input.resolvedModel.model,
    };

    const agent = new AidenAgent({
      provider:             adapter,
      // v4.6 Phase 1 — 'daemon' context filter excludes REPL-only
      // tools (`spawn_sub_agent` per Q6). Tools without an explicit
      // `contexts` field stay visible to both REPL and daemon.
      tools:                chatOnly ? [] : deps.toolRegistry.getSchemas(undefined, 'daemon'),
      toolExecutor,
      maxTurns:             chatOnly ? 1 : maxTurns,
      auxiliaryClient:      chatOnly ? undefined : deps.auxiliaryClient,
      // v4.5 Phase 7 — explicit sessionId option threads per-trigger
      // keying through to v4.4 docker session reuse + v4.3 browser
      // observer + v4.2 TurnState.
      sessionId:            input.sessionId,
      // Daemon mode wires the dispatcher's run_events hooks here.
      // No display-side onToolCall wrapping — the dispatcher's
      // emission is the only consumer.
      onToolCall:           input.hooks.onToolCall,
      onBudgetWarning:      input.hooks.onBudgetWarning,
      promptBuilder:        chatOnly ? undefined : deps.promptBuilder,
      promptBuilderOptions: chatOnly ? undefined : pbOpts,
      providerId:           input.resolvedModel.provider,
      modelId:              input.resolvedModel.model,
      resolveVerifiedFlag:  deps.resolveVerifiedFlag,
      resolveToolset:       deps.resolveToolset,
      resolveMutates:       deps.resolveMutates,
      resolveUiOnly:        deps.resolveUiOnly,
      resolveToolInteraction: deps.resolveToolInteraction,
      externalCodingRequirement: chatOnly ? undefined : deps.externalCodingRequirement,
      learningContextProvider: deps.learningContextProvider,
      learningScopes: deps.learningScopes,
      plannerGuard,
      // Memory snapshot refresh — daemon agent doesn't track dirty
      // bits because each instance is short-lived; we provide the
      // refresh callback so honestyEnforcement (and any future
      // consumer that needs a current memory snapshot) can rebuild.
      refreshMemorySnapshot: () => deps.memoryManager.loadSnapshot(),
      // v4.7.0 Phase 2.4 — HonestyEnforcement is now structural
      // (reads tool trace only, no natural-language scanning) and
      // cheap enough to run on autonomous daemon turns. Mode mirrors
      // the REPL's config-resolved value (default 'enforce'); the
      // footer appended in enforce mode is captured by the daemon
      // dispatcher's run_events and surfaced in the channel reply.
      honestyEnforcement: new HonestyEnforcement(deps.honestyMode ?? 'enforce'),
      // Scope cuts (Phase 7b, still deferred): no skillTeacher or skillMiner.
      // The shared PlannerGuard is local in its default mode and keeps
      // canonical runtime status visible for self-awareness questions.
    });

    // Q-P7b-4(b) — minimal per-turn stdout line for tail-friendly
    // operator debugging. Fires on builder exit; the dispatcher's
    // `dispatcher:completed` run_event carries the same data in
    // structured form for sqlite queries.
    //
    // We attach this as a post-construct log via the abort signal's
    // 'abort' event; if the runner aborts the turn (budget watcher
    // tripped), the line still surfaces. The dispatcher emits its
    // own log; the goal here is a one-liner the operator can grep.
    //
    // Note: the actual finishReason + duration is the dispatcher's
    // job to log after runConversation returns — we don't have
    // that info here in the builder closure. Phase 7b ships the
    // "starting turn" line; "completed turn" is handled inside
    // realAgentRunner.ts.
    // Q-P7b-4(b) stdout one-liner. sessionId follows
    // `trigger:<source>:<sourceKey>:<hash>` so operators can grep by
    // source. Per-turn duration + finishReason are logged separately
    // by the dispatcher's realAgentRunner.ts when the turn completes.
    log(`[daemon-turn] starting sessionId=${input.sessionId} model=${input.resolvedModel.provider}/${input.resolvedModel.model} policy=${input.approvalPolicy}`);
    void turnStartMs;     // kept for symmetry; the dispatcher computes its own duration

    return agent;
  };
  builder.resolveReadOnlyWorkerProvider = async (binding) => ({
    adapter: await deps.resolver.resolve({
      providerId: binding.providerId,
      modelId: binding.modelId,
      paths: deps.paths,
    }),
    paths: deps.paths,
    providerId: binding.providerId,
    modelId: binding.modelId,
    providerRuntimeIdentity: binding.providerRuntimeIdentity,
    credentialReference: binding.credentialReference,
    endpointReference: binding.endpointReference,
  });
  builder.executeAutomationScript = async (input) => {
    validateScriptSpec(input.spec);
    const approvalEngine = new ApprovalEngine(input.approvalMode === 'always' ? 'manual' : 'smart');
    approvalEngine['callbacks'] = input.approvalCallbacks;
    const execution = currentJobExecutionContext();
    if (!execution) throw new Error('Automation ScriptSpec requires an exact durable Job execution context');
    const continuationAuthority = deps.toolContext?.automationApprovalContinuations;
    const ownerId = continuationAuthority
      ? execution.engine.getAttempt(execution.attemptId)?.leaseOwner
      : null;
    if (continuationAuthority && !ownerId) {
      throw new Error('Automation ScriptSpec requires an active durable lease owner');
    }
    const calls = input.spec.steps.map((step, index) => ({
      id: `automation-script:${execution.attemptId}:${execution.generation}:step:${index + 1}`,
      name: step.kind === 'read_file' ? 'file_read'
        : step.kind === 'write_file' ? 'file_write'
        : step.kind === 'list_directory' ? 'file_list'
        : step.kind === 'app_action' ? (step.operation === 'read' ? 'app_read' : 'app_action') : 'fetch_url',
      arguments: step.kind === 'read_file'
        ? { path: step.path, ...(step.maxBytes === undefined ? {} : { maxBytes: step.maxBytes }) }
        : step.kind === 'write_file'
          ? { path: step.path, content: step.content }
          : step.kind === 'list_directory'
            ? { path: step.path, ...(step.maxEntries === undefined ? {} : { maxEntries: step.maxEntries }) }
            : step.kind === 'app_action' ? {
                provider_id: step.providerId, toolkit_id: step.toolkitId, action_id: step.actionId,
                schema_version: step.schemaVersion, provider_action_version: step.providerActionVersion,
                account_id: step.accountId, input: structuredClone(step.input),
                request_id: `automation-script:${execution.jobId}:step:${index + 1}`,
              } : { url: step.url },
    }));
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('Automation ScriptSpec runtime budget exhausted')), input.spec.maxRuntimeMs);
    timer.unref?.();
    const signal = AbortSignal.any([input.signal, timeout.signal]);
    const results = [];
    try {
      const resumable = continuationAuthority?.findResume(
        execution.jobId,
        execution.attemptId,
        execution.generation,
      );
      const firstStep = resumable?.stepIndex ?? 0;
      for (let stepIndex = firstStep; stepIndex < calls.length; stepIndex += 1) {
        const call = calls[stepIndex]!;
        if (signal.aborted) throw signal.reason ?? new Error('Automation ScriptSpec cancelled');
        const continuation = continuationAuthority
          ? createAutomationApprovalContinuationRuntime({
              authority: continuationAuthority,
              handle: execution,
              ownerId: ownerId!,
              scriptSpec: input.spec,
              stepIndex,
            })
          : undefined;
        const executor = deps.toolContext
          ? deps.toolRegistry.buildExecutor({
              ...deps.toolContext,
              approvalEngine,
              ...(continuation ? { automationApprovalContinuation: continuation } : {}),
            })
          : deps.toolExecutor;
        input.onToolCall(call, 'before');
        let result = await executor(call, signal);
        if (!result.error && (call.name === 'app_read' || call.name === 'app_action')) {
          const observation = result.result as { outcome?: string; content?: { verification?: string } } | undefined;
          if (observation?.outcome !== 'succeeded'
            || (call.name === 'app_action' && observation.content?.verification !== 'verified')) {
            result = { ...result, error: 'App outcome was not verified; inspect Evidence and reconcile before retrying.' };
          }
        }
        continuation?.settle(result);
        input.onToolCall(call, 'after', result);
        results.push(result);
        if (result.error) break;
      }
      return results;
    } finally {
      clearTimeout(timer);
    }
  };
  builder.executeAutomationDelivery = async (input) => {
    const execution = currentJobExecutionContext();
    if (!execution) throw new Error('Automation delivery requires an exact durable Job execution context');
    const approvalEngine = new ApprovalEngine(input.approvalMode === 'always' ? 'manual' : 'smart');
    approvalEngine['callbacks'] = input.approvalCallbacks;
    const executor = deps.toolContext
      ? deps.toolRegistry.buildExecutor({ ...deps.toolContext, approvalEngine })
      : deps.toolExecutor;
    const actionInput = { ...input.spec.input };
    if (input.spec.contentField) actionInput[input.spec.contentField] = input.content;
    const call: ToolCallRequest = {
      id: `automation-delivery:${execution.attemptId}:${execution.generation}`,
      name: 'app_action',
      arguments: {
        provider_id: input.spec.providerId,
        toolkit_id: input.spec.toolkitId,
        action_id: input.spec.actionId,
        schema_version: input.spec.schemaVersion,
        provider_action_version: input.spec.providerActionVersion,
        account_id: input.spec.destinationRef,
        input: actionInput,
        request_id: `automation-delivery:${input.occurrenceId}`,
      },
    };
    if (input.signal.aborted) throw input.signal.reason ?? new Error('Automation delivery cancelled');
    input.onToolCall(call, 'before');
    const result = await executor(call, input.signal);
    input.onToolCall(call, 'after', result);
    return result;
  };
  builder.recoverExternalCoding = deps.recoverExternalCoding;
  return builder;
}
