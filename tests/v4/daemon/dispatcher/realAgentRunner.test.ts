/**
 * v4.5 Phase 7 — realAgentRunner integration tests.
 *
 * Uses a STUB AidenAgent (just enough to satisfy the AgentBuilder
 * contract). Verifies that the runner:
 *   1. Builds the agent via the injected builder with correct context
 *   2. Emits dispatcher:invoked + dispatcher:completed run_events
 *   3. Captures finishReason from the agent's result
 *   4. Rejects pre-turn when daily budget exhausted (trigger_quota)
 *   5. Surfaces tool_call_started + tool_call_completed via the hooks
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../../../core/v4/daemon/db/migrations';
import { createRunStore } from '../../../../core/v4/daemon/runStore';
import { createTaskStore } from '../../../../core/v4/daemon/taskStore';
import { createArtifactStore } from '../../../../core/v4/daemon/artifactStore';
import { createJobEngine } from '../../../../core/v4/daemon/jobEngine';
import { createJobControlAuthority } from '../../../../core/v4/daemon/jobControlAuthority';
import {
  createRealAgentRunner,
  readTriggerEventModelBinding,
} from '../../../../core/v4/daemon/dispatcher/realAgentRunner';
import { createTriggerBus } from '../../../../core/v4/daemon/triggerBus';
import type {
  AgentBuilder,
} from '../../../../core/v4/daemon/dispatcher/realAgentRunner';
import type {
  DaemonAgentInput,
} from '../../../../core/v4/daemon/dispatcher/agentRunner';
import type { AidenAgent, AidenAgentResult } from '../../../../core/v4/aidenAgent';
import { SessionStore } from '../../../../core/v4/sessionStore';
import { createAutomationAuthority } from '../../../../core/v4/automation/automationAuthority';
import { createOccurrenceAuthority } from '../../../../core/v4/automation/occurrenceAuthority';

let db: Database.Database;
let runStore: ReturnType<typeof createRunStore>;
const PERSISTED = { provider: 'ollama', model: 'llama3.2' };

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO daemon_instances
    (instance_id, pid, hostname, started_at, last_heartbeat, version)
    VALUES (?, ?, ?, ?, ?, ?)`).run('inst-1', 1, 'h', Date.now(), Date.now(), '4.5.0');
  runStore = createRunStore({ db });
  delete process.env.AIDEN_DAEMON_DAILY_BUDGET;
  delete process.env.AIDEN_DAEMON_MODEL;
});
afterEach(() => {
  try { db.close(); } catch { /* noop */ }
  delete process.env.AIDEN_DAEMON_DAILY_BUDGET;
  delete process.env.AIDEN_DAEMON_MODEL;
});

function mkInput(over: Partial<DaemonAgentInput> = {}): DaemonAgentInput {
  return {
    sessionId:      'trigger:file:t1:abc',
    instanceId:     'inst-1',
    triggerEventId: 1,
    triggerContext: {
      triggerId:      't1',
      source:         'file',
      sourceKey:      't1',
      fireReason:     'fs.modified',
      eventId:        1,
      attempt:        1,
      maxAttempts:    3,
      promptTemplate: null,
    },
    initialMessage: 'Hello',
    deliverOnly:    false,
    ...over,
  };
}

function stubAgent(result: AidenAgentResult | Error): AidenAgent {
  return {
    runConversation: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as AidenAgent;
}

function mkResult(over: Partial<{ finishReason: string; usage: { totalTokens: number } }> = {}): AidenAgentResult {
  return {
    finishReason: 'stop',
    ...over,
  } as unknown as AidenAgentResult;
}

it('reads the immutable admitted provider/model binding instead of later mutable settings', () => {
  const event = createTriggerBus({ db }).insert({
    source: 'manual', sourceKey: 'workbench-web', idempotencyKey: 'exact-model-binding',
    payload: {
      body: { prompt: 'inspect once' },
      model_binding: { provider: 'anthropic', model: 'claude-sonnet-4-6', source: 'session' },
    },
  });
  expect(readTriggerEventModelBinding(db, event.id)).toEqual({
    provider: 'anthropic', model: 'claude-sonnet-4-6',
  });
});

describe('createRealAgentRunner durable identity', () => {
  it('detaches an active restartable-host Attempt instead of cancelling the Job', async () => {
    const engine = createJobEngine({ db });
    let started!: () => void;
    const executing = new Promise<void>((resolve) => { started = resolve; });
    const runner = createRealAgentRunner({
      db,
      runStore,
      jobEngine: engine,
      taskStore: createTaskStore({ db }),
      detachJobsOnDispose: true,
      persistedDefault: PERSISTED,
      agentBuilder: (({ abortSignal }) => ({
        runConversation: async () => {
          started();
          await new Promise<void>((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
          });
          return mkResult();
        },
      } as unknown as AidenAgent)) as AgentBuilder,
    });

    const invocation = runner.invoke(mkInput());
    await executing;
    await runner.dispose?.('Workbench host shutdown');
    await expect(invocation).rejects.toMatchObject({ name: 'DurableJobHostDetachedError' });

    const job = engine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    const attempt = engine.getAttempt(job.activeAttemptId!)!;
    expect(job).toMatchObject({ status: 'waiting', terminalOutcome: null });
    expect(attempt).toMatchObject({ status: 'waiting', leaseOwner: null });
  });

  it('settles a typed automation ScriptSpec without invoking a model agent', async () => {
    const event = createTriggerBus({ db }).insert({
      source: 'manual', sourceKey: 'automation-script', idempotencyKey: 'automation-script-1', payload: {},
    });
    let agentBuilds = 0;
    const builder = (() => { agentBuilds += 1; return stubAgent(mkResult()); }) as AgentBuilder;
    builder.executeAutomationScript = async ({ onToolCall }) => {
      const call = { id: 'automation-script-step-1', name: 'file_read', arguments: { path: 'package.json' } };
      onToolCall(call, 'before');
      const result = { id: call.id, name: call.name, result: { bytes: 10 } };
      onToolCall(call, 'after', result);
      return [result];
    };
    const engine = createJobEngine({ db });
    const runner = createRealAgentRunner({
      db, runStore, jobEngine: engine, taskStore: createTaskStore({ db }),
      agentBuilder: builder, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput({
      triggerEventId: event.id,
      automationScriptSpec: {
        version: 1, maxRuntimeMs: 5_000,
        steps: [{ kind: 'read_file', path: 'package.json' }],
      },
    }));

    expect(result).toMatchObject({ finishReason: 'stop', finalization: { status: 'completed', outcome: 'verified' } });
    expect(agentBuilds).toBe(0);
    expect(engine.listJobs()).toHaveLength(1);
    expect(engine.listJobs()[0].status).toBe('completed');
  });

  it('records optional delivery failure without rewriting successful work as a failed Job', async () => {
    db.prepare(
      `INSERT INTO connected_accounts (
         account_id,provider_id,toolkit_id,owner_id,workspace_id,label,
         provider_account_ref,status,health,created_at,updated_at
       ) VALUES ('account_delivery','composio','slack','owner-a','workspace-a','Ops',
         'provider-account','active','healthy',1,1)`,
    ).run();
    const automation = createAutomationAuthority({ db }).create({
      name: 'Optional notification',
      action: { kind: 'prompt', prompt: 'Prepare the report.' },
      trigger: { kind: 'manual' },
      policies: { misfire: { kind: 'skip' }, overlap: 'skip', retry: { maxAttempts: 1 } },
      capabilities: ['apps.use'], credentialRefs: ['account_delivery'],
      delivery: {
        destinationRef: 'account_delivery', providerId: 'composio', toolkitId: 'slack',
        actionId: 'send_message', schemaVersion: 'schema-1', providerActionVersion: 'provider-7',
        input: { channel: 'ops' }, contentField: 'text', mode: 'on_success',
      },
      createdBy: 'owner-a', ownerId: 'owner-a', workspaceId: 'workspace-a',
    });
    const bus = createTriggerBus({ db });
    const event = bus.insert({
      source: 'manual', sourceKey: automation.definition.id, idempotencyKey: 'optional-delivery', payload: {},
    });
    const claim = bus.claim({ source: 'manual', ownerId: 'inst-1', leaseMs: 60_000 });
    if (!claim) throw new Error('claim');
    const engine = createJobEngine({ db });
    const admitted = createOccurrenceAuthority({ db, jobEngine: engine }).admitClaimed({
      triggerEventId: event.id, claimToken: claim.claimToken,
      automationId: automation.definition.id, revisionId: automation.revision.id,
      triggerKind: 'manual', sourceIdentity: 'optional-delivery', instanceId: 'inst-1',
    });
    if (admitted.disposition !== 'admitted') throw new Error('admission');
    const builder = (() => stubAgent({
      ...mkResult(), finalContent: 'The report is complete.', turnCount: 1,
    } as AidenAgentResult)) as AgentBuilder;
    builder.executeAutomationDelivery = async () => ({
      id: 'delivery', name: 'app_action', error: 'notification provider unavailable',
    });
    const runner = createRealAgentRunner({
      db, runStore, jobEngine: engine, taskStore: createTaskStore({ db }),
      agentBuilder: builder, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput({
      triggerEventId: event.id,
      initialMessage: admitted.goal,
      admission: admitted,
      automationOccurrenceId: admitted.occurrenceId,
      automationDeliverySpec: admitted.deliverySpec,
    }));

    expect(result.finishReason).toBe('stop');
    expect(engine.getJob(admitted.jobId)?.status).toBe('completed');
    const occurrence = db.prepare('SELECT detail_json FROM automation_occurrences WHERE occurrence_id = ?')
      .get(admitted.occurrenceId) as { detail_json: string };
    expect(JSON.parse(occurrence.detail_json)).toMatchObject({
      delivery: { state: 'failed', detail: 'notification provider unavailable' },
    });
  });

  it('loads the durable Workbench conversation and records one authoritative reply', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'session_workbench_history';
      sessionStore.ensureSession(sessionId, { title: 'History' });
      sessionStore.appendMessage(sessionId, { role: 'user', content: 'earlier question', turnNumber: 4 });
      sessionStore.appendMessage(sessionId, { role: 'assistant', content: 'earlier answer', turnNumber: 4 });
      sessionStore.appendMessage(sessionId, { role: 'user', content: 'current question', turnNumber: 5 });
      let seenHistory: unknown[] = [];
      const agent = {
        runConversation: async (history: unknown) => {
          seenHistory = history as unknown[];
          return { ...mkResult(), finalContent: 'current answer', turnCount: 1 } as AidenAgentResult;
        },
      } as unknown as AidenAgent;
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        agentBuilder: () => agent, persistedDefault: PERSISTED,
      });

      await runner.invoke(mkInput({ sessionId, triggerEventId: 5, initialMessage: 'current question' }));

      expect((seenHistory as Array<{ role: string; content: string }>).map((message) => message.content))
        .toEqual(['earlier question', 'earlier answer', 'current question']);
      expect(sessionStore.getMessages(sessionId).filter((message) => message.turnNumber === 5))
        .toMatchObject([
          { role: 'user', content: 'current question' },
          { role: 'assistant', content: 'current answer' },
        ]);
    } finally {
      sessionStore.close();
    }
  });

  it('executes a retry from a virtual original prompt without duplicating durable user history', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'session_workbench_retry';
      sessionStore.ensureSession(sessionId, { title: 'Retry' });
      sessionStore.appendMessage(sessionId, { role: 'user', content: 'run the fixture', turnNumber: 7 });
      sessionStore.appendMessage(sessionId, { role: 'assistant', content: 'Stopped.', turnNumber: 7 });
      let seenHistory: Array<{ role: string; content: string }> = [];
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        persistedDefault: PERSISTED,
        agentBuilder: (() => ({
          runConversation: async (
            history: Array<{ role: string; content: string }>,
            options: { onConversationCheckpoint?: (messages: unknown[]) => void },
          ) => {
            seenHistory = history;
            options.onConversationCheckpoint?.([
              ...history,
              { role: 'assistant', content: 'retry checkpoint' },
            ]);
            return { ...mkResult(), finalContent: 'retry completed', turnCount: 1 } as AidenAgentResult;
          },
        } as unknown as AidenAgent)) as AgentBuilder,
      });

      const result = await runner.invoke(mkInput({
        sessionId,
        triggerEventId: 9,
        conversationAnchorTriggerEventId: 7,
        initialMessage: 'run the fixture',
      }));

      expect(result.finishReason).toBe('stop');
      expect(seenHistory.slice(-2)).toEqual([
        { role: 'assistant', content: 'Stopped.' },
        { role: 'user', content: 'run the fixture' },
      ]);
      expect(sessionStore.getMessages(sessionId).filter((message) => message.role === 'user')).toMatchObject([
        { content: 'run the fixture', turnNumber: 7 },
      ]);
      expect(sessionStore.getMessages(sessionId).filter((message) => message.turnNumber === 9)).toMatchObject([
        { role: 'assistant', content: 'retry completed' },
      ]);
    } finally {
      sessionStore.close();
    }
  });

  it('creates the canonical daemon conversation before persisting its first checkpoint', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'automation:automation_checkpoint';
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        persistedDefault: PERSISTED,
        agentBuilder: (() => ({
          runConversation: async (
            history: unknown[],
            options: { onConversationCheckpoint?: (messages: unknown[]) => void },
          ) => {
            options.onConversationCheckpoint?.([
              ...history,
              { role: 'assistant', content: 'automation checkpoint' },
            ]);
            return { ...mkResult(), finalContent: 'automation complete', turnCount: 1 } as AidenAgentResult;
          },
        } as unknown as AidenAgent)) as AgentBuilder,
      });

      const result = await runner.invoke(mkInput({
        sessionId,
        initialMessage: 'run the automation once',
      }));

      expect(result.finishReason).toBe('stop');
      expect(sessionStore.getSession(sessionId)).not.toBeNull();
      expect(sessionStore.getMessages(sessionId)).toMatchObject([
        { role: 'user', content: 'run the automation once' },
        { role: 'assistant', content: 'automation complete' },
      ]);
    } finally {
      sessionStore.close();
    }
  });

  it('persists consecutive automation turns in their shared durable session', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'automation:consecutive-occurrences';
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        persistedDefault: PERSISTED,
        agentBuilder: (() => ({
          runConversation: async (
            history: unknown[],
            options: { onConversationCheckpoint?: (messages: unknown[]) => void },
          ) => {
            options.onConversationCheckpoint?.([
              ...history,
              { role: 'assistant', content: 'automation checkpoint' },
            ]);
            return { ...mkResult(), finalContent: 'automation complete', turnCount: 1 } as AidenAgentResult;
          },
        } as unknown as AidenAgent)) as AgentBuilder,
      });

      await expect(runner.invoke(mkInput({
        sessionId,
        triggerEventId: 1,
        initialMessage: 'run the first occurrence',
      }))).resolves.toMatchObject({ finishReason: 'stop' });
      await expect(runner.invoke(mkInput({
        sessionId,
        triggerEventId: 2,
        initialMessage: 'run the second occurrence',
      }))).resolves.toMatchObject({ finishReason: 'stop' });

      expect(sessionStore.getMessages(sessionId).filter((message) => message.role === 'user'))
        .toMatchObject([
          { content: 'run the first occurrence', turnNumber: 1 },
          { content: 'run the second occurrence', turnNumber: 2 },
        ]);
    } finally {
      sessionStore.close();
    }
  });

  it('restores an exact in-flight tool tail without creating a second provider plan', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'session_workbench_mid_turn_restart';
      sessionStore.ensureSession(sessionId, { title: 'Restart' });
      sessionStore.appendMessage(sessionId, { role: 'user', content: 'write once', turnNumber: 11 });
      const pendingCall = {
        id: 'provider-call-stable', name: 'file_write',
        arguments: { path: 'restart.txt', content: 'same' },
      };
      let checkpointStarted!: () => void;
      const checkpointReady = new Promise<void>((resolve) => { checkpointStarted = resolve; });
      const first = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        detachJobsOnDispose: true, persistedDefault: PERSISTED,
        agentBuilder: (({ abortSignal }) => ({
          runConversation: async (
            history: unknown[],
            options: { onConversationCheckpoint?: (messages: unknown[], phase: string) => void },
          ) => {
            options.onConversationCheckpoint?.([
              ...history,
              { role: 'assistant', content: '', toolCalls: [pendingCall] },
            ], 'pending_tools');
            checkpointStarted();
            await new Promise<void>((_resolve, reject) => {
              abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
            });
            return mkResult();
          },
        } as unknown as AidenAgent)) as AgentBuilder,
      });
      const input = mkInput({
        sessionId, triggerEventId: 11, initialMessage: 'write once', instanceId: 'inst-1',
      });
      const invocation = first.invoke(input);
      await checkpointReady;
      await first.dispose?.('restart');
      await expect(invocation).rejects.toMatchObject({ name: 'DurableJobHostDetachedError' });

      const engine = createJobEngine({ db });
      const detached = engine.listJobs({ sessionId })[0]!;
      let restoredHistory: unknown[] = [];
      let resumeIds: readonly string[] | undefined;
      const second = createRealAgentRunner({
        db, runStore, jobEngine: engine, taskStore: createTaskStore({ db }), sessionStore,
        detachJobsOnDispose: true, persistedDefault: PERSISTED,
        agentBuilder: (() => ({
          runConversation: async (history: unknown[], options: { resumePendingToolCallIds?: readonly string[] }) => {
            restoredHistory = history;
            resumeIds = options.resumePendingToolCallIds;
            return { ...mkResult(), finalContent: 'done once', turnCount: 1 } as AidenAgentResult;
          },
        } as unknown as AidenAgent)) as AgentBuilder,
      });
      const attempt = engine.getAttempt(detached.activeAttemptId!)!;
      await second.invoke({
        ...input,
        admission: {
          jobId: detached.id, attemptId: attempt.id, runId: attempt.rowId,
          generation: attempt.generation, fenceToken: attempt.fenceToken!, reused: true,
        },
      });

      expect(restoredHistory).toContainEqual(expect.objectContaining({
        role: 'assistant', toolCalls: [pendingCall],
      }));
      expect(resumeIds).toEqual([pendingCall.id]);
      expect(sessionStore.getMessages(sessionId).filter((message) =>
        message.turnNumber === 11 && message.role === 'assistant' && message.toolCalls?.length,
      )).toHaveLength(1);
    } finally {
      sessionStore.close();
    }
  });

  it('persists a bounded safe failure turn for immediate follow-up context', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'session_workbench_failure';
      sessionStore.ensureSession(sessionId, { title: 'Failure' });
      sessionStore.appendMessage(sessionId, { role: 'user', content: 'perform the task', turnNumber: 7 });
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        agentBuilder: () => stubAgent(new Error('provider authorization: token=private-value')),
        persistedDefault: PERSISTED,
      });

      const result = await runner.invoke(mkInput({
        sessionId, triggerEventId: 7, initialMessage: 'perform the task',
      }));

      expect(result.finishReason).toBe('error');
      expect(sessionStore.getMessages(sessionId)).toMatchObject([
        { role: 'user', content: 'perform the task', turnNumber: 7 },
        { role: 'assistant', turnNumber: 7 },
      ]);
      const failure = sessionStore.getMessages(sessionId).find((message) => message.role === 'assistant')!;
      expect(failure.content).toContain('authorization: [redacted]');
      expect(failure.content).not.toContain('private-value');
      expect(failure.content.length).toBeLessThanOrEqual(505);
    } finally {
      sessionStore.close();
    }
  });

  it('persists operator-safe reconciliation guidance instead of an internal stale-fence error', async () => {
    const sessionStore = new SessionStore(':memory:');
    try {
      const sessionId = 'session_workbench_reconciliation';
      sessionStore.ensureSession(sessionId, { title: 'Reconciliation' });
      sessionStore.appendMessage(sessionId, { role: 'user', content: 'try another coding task', turnNumber: 8 });
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: createJobEngine({ db }),
        taskStore: createTaskStore({ db }), sessionStore,
        agentBuilder: () => stubAgent(new Error('DurableToolCallConflictError: Durable ToolCall verification rejected: stale_fence')),
        persistedDefault: PERSISTED,
      });

      await runner.invoke(mkInput({
        sessionId, triggerEventId: 8, initialMessage: 'try another coding task',
      }));

      const failure = sessionStore.getMessages(sessionId).find((message) => message.role === 'assistant')!;
      expect(failure.content).toBe('⚠ Execution authority changed before verification. Review or reconcile the retained work before continuing.');
      expect(failure.content).not.toMatch(/DurableToolCallConflictError|stale_fence/u);
    } finally {
      sessionStore.close();
    }
  });

  it('registers verifier-approved file artifacts under the exact durable run', async () => {
    const jobEngine = createJobEngine({ db });
    const taskStore = createTaskStore({ db });
    const artifactStore = createArtifactStore({ db });
    const agent = stubAgent({
      finishReason: 'stop', finalContent: 'created', turnCount: 1,
      toolCallTrace: [{
        name: 'file_write',
        result: { success: true, path: 'C:\\Temp\\sun.svg', bytes: 128 },
        verification: { ok: true },
      }],
    } as unknown as AidenAgentResult);
    const runner = createRealAgentRunner({
      db, runStore, jobEngine, taskStore, artifactStore,
      agentBuilder: () => agent, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());
    const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    expect(artifactStore.listRecent({ sessionId: 'trigger:file:t1:abc' })).toMatchObject([{
      path: 'C:\\Temp\\sun.svg', tool: 'file_write', runId: result.runId, taskId: job.id,
    }]);
  });

  it('replaces a clean parent draft when a required child failed verification', async () => {
    const engine = createJobEngine({ db });
    const sessionStore = new SessionStore(':memory:');
    const sessionId = 'session_required_child_failure';
    sessionStore.ensureSession(sessionId, { title: 'Required child' });
    try {
      const agent = {
        runConversation: async () => {
          const parent = engine.listJobs({ sessionId })[0]!;
          const child = engine.submitJob({
            entryPoint: 'automation', source: 'test', sessionId: 'automation:required-child',
            instanceId: 'inst-1', idempotencyNamespace: 'required-child-test',
            idempotencyKey: 'child', requestFingerprint: 'child', goal: 'Return CHILD_OK',
            parentJobId: parent.id, rootJobId: parent.rootJobId,
            childContract: {
              required: true, workerId: 'automation:test', capabilities: [],
              allowedResources: {}, budget: {},
            },
          });
          const lease = engine.claimAttempt({ attemptId: child.attemptId, ownerId: 'child-owner', ttlMs: 30_000 });
          if (!lease.acquired || !lease.fenceToken || lease.generation === undefined) throw new Error('child claim failed');
          engine.transitionAttempt({
            attemptId: child.attemptId, expectedStateVersion: 1, generation: lease.generation,
            fenceToken: lease.fenceToken, to: 'running', eventIdempotencyKey: 'child-attempt-running', producer: 'test',
          });
          engine.transitionJob({
            jobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
            fenceToken: lease.fenceToken, expectedStateVersion: 0, to: 'running',
            eventIdempotencyKey: 'child-job-running', producer: 'test',
          });
          engine.recordChildResult({
            childJobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
            fenceToken: lease.fenceToken, status: 'failed', evidence: { verdict: 'verification_failed' },
            evidenceHandles: [{ kind: 'job', value: child.jobId }], producer: 'test', idempotencyKey: 'child-result-failed',
          });
          engine.transitionAttempt({
            attemptId: child.attemptId, expectedStateVersion: 2, generation: lease.generation,
            fenceToken: lease.fenceToken, to: 'failed', eventIdempotencyKey: 'child-attempt-failed', producer: 'test',
          });
          engine.finalizeJob({
            jobId: child.jobId, attemptId: child.attemptId, generation: lease.generation,
            fenceToken: lease.fenceToken, expectedStateVersion: 1, status: 'failed',
            outcome: 'verification_failed', finishReason: 'verification_failed', evidence: {},
            eventIdempotencyKey: 'child-job-failed', producer: 'test',
          });
          return {
            ...mkResult(), turnCount: 1, toolCallTrace: [],
            finalContent: 'The Automation lifecycle completed successfully.',
          } as AidenAgentResult;
        },
      } as unknown as AidenAgent;
      const runner = createRealAgentRunner({
        db, runStore, jobEngine: engine, taskStore: createTaskStore({ db }), sessionStore,
        agentBuilder: () => agent, persistedDefault: PERSISTED,
      });

      const result = await runner.invoke(mkInput({ sessionId, initialMessage: 'Run the Automation and report the result' }));

      const parent = engine.listJobs({ sessionId })[0]!;
      expect(parent).toMatchObject({ status: 'failed', terminalOutcome: 'required_child_verification_failed' });
      expect(result).toMatchObject({
        finishReason: 'error',
        finalization: { status: 'failed', outcome: 'required_child_verification_failed' },
      });
      expect(result.finalContent).toMatch(/did not complete successfully/i);
      expect(result.finalContent).not.toMatch(/lifecycle completed successfully/i);
      expect(engine.listEvents(parent.id).filter((event) => event.type === 'job.required_child_contradiction')).toHaveLength(1);
      const replies = runStore.listEvents(result.runId).filter((event) => event.name === 'assistant_message');
      expect(replies.map((event) => JSON.parse(event.payload).text).join('')).toBe(result.finalContent);
      expect(sessionStore.getMessages(sessionId).filter((message) => message.role === 'assistant')).toMatchObject([
        { content: result.finalContent },
      ]);
    } finally {
      sessionStore.close();
    }
  });

  it('creates and starts the Job and Attempt before invoking the agent', async () => {
    const jobEngine = createJobEngine({ db });
    const agent = stubAgent({
      ...mkResult(), turnCount: 1, toolCallTrace: [],
    } as AidenAgentResult);
    const original = agent.runConversation.bind(agent);
    agent.runConversation = async (...args: Parameters<AidenAgent['runConversation']>) => {
      const jobs = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' });
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ status: 'running', workspaceId: process.cwd() });
      expect(jobEngine.listAttempts(jobs[0]!.id)[0]).toMatchObject({ status: 'running' });
      return original(...args);
    };
    const runner = createRealAgentRunner({
      db, runStore, jobEngine, taskStore: createTaskStore({ db }),
      agentBuilder: () => agent, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());

    const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    expect(result.runId).toBe(jobEngine.listAttempts(job.id)[0]!.rowId);
    expect(job.status).toBe('completed');
    expect(jobEngine.listAttempts(job.id)[0]!.status).toBe('succeeded');
  });

  it('applies durable pause only at the loop safe boundary without terminalizing the Job', async () => {
    const jobEngine = createJobEngine({ db });
    const controls = createJobControlAuthority({ db, jobEngine });
    const agent = {
      runConversation: async (
        _history: unknown,
        options: { waitForResumeIfPaused?: () => Promise<void> },
      ) => {
        const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
        const attempt = jobEngine.getAttempt(job.activeAttemptId!)!;
        controls.commands.request({
          jobId: job.id, attemptId: attempt.id, generation: attempt.generation,
          kind: 'pause', source: 'api', idempotencyNamespace: 'test', idempotencyKey: 'pause-boundary',
        });
        await options.waitForResumeIfPaused?.();
        throw new Error('pause boundary unexpectedly resumed');
      },
    } as unknown as AidenAgent;
    const runner = createRealAgentRunner({
      db, runStore, jobEngine, taskStore: createTaskStore({ db }),
      agentBuilder: () => agent, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());
    const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    expect(result).toMatchObject({ finishReason: 'interrupted', error: 'paused' });
    expect(job.status).toBe('paused');
    expect(jobEngine.getAttempt(job.activeAttemptId!)?.status).toBe('waiting');
    expect(runStore.listEvents(result.runId).map((event) => event.name)).toContain('dispatcher:paused');
  });

  it('observes cross-process cancellation, aborts the active invocation, and rejects late finalization', async () => {
    const jobEngine = createJobEngine({ db });
    const controls = createJobControlAuthority({ db, jobEngine });
    const agent = {
      runConversation: async (_history: unknown, options: { signal?: AbortSignal }) => {
        const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
        const attempt = jobEngine.getAttempt(job.activeAttemptId!)!;
        controls.commands.request({
          jobId: job.id, attemptId: attempt.id, generation: attempt.generation,
          kind: 'cancel', source: 'workbench', idempotencyNamespace: 'test', idempotencyKey: 'cancel-active',
        });
        await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
        throw options.signal?.reason ?? new Error('cancelled');
      },
    } as unknown as AidenAgent;
    const runner = createRealAgentRunner({
      db, runStore, jobEngine, taskStore: createTaskStore({ db }),
      agentBuilder: () => agent, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());
    const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    expect(result.finishReason).toBe('interrupted');
    expect(job.status).toBe('cancelled');
    expect(jobEngine.listAttempts(job.id)).toHaveLength(1);
    expect(jobEngine.listEvents(job.id).filter((event) => event.type === 'job.cancelled')).toHaveLength(1);
  });
});

describe('createRealAgentRunner — builder invocation', () => {
  it('calls builder with sessionId + resolvedModel + approvalPolicy', async () => {
    const seen: { sessionId?: string; provider?: string; model?: string; policy?: string } = {};
    const builder: AgentBuilder = (b) => {
      seen.sessionId = b.sessionId;
      seen.provider  = b.resolvedModel.provider;
      seen.model     = b.resolvedModel.model;
      seen.policy    = b.approvalPolicy;
      return stubAgent(mkResult({ finishReason: 'stop' }));
    };
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    expect(seen.sessionId).toBe('trigger:file:t1:abc');
    expect(seen.provider).toBe('ollama');
    expect(seen.model).toBe('llama3.2');
    expect(seen.policy).toBe('safe-only');     // default
    expect(result.finishReason).toBe('stop');
  });

  it('reads trigger spec for model + approval override', async () => {
    db.prepare(`INSERT INTO triggers (id, source, name, spec_json, enabled, prompt_template, deliver_only, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      't1', 'file', 'mytrig',
      JSON.stringify({ provider: 'groq', model: 'llama-3.1-70b', daemonApproval: 'caution-ok' }),
      1, null, 0, Date.now(), Date.now(),
    );
    const seen: { provider?: string; model?: string; policy?: string } = {};
    const builder: AgentBuilder = (b) => {
      seen.provider = b.resolvedModel.provider;
      seen.model    = b.resolvedModel.model;
      seen.policy   = b.approvalPolicy;
      return stubAgent(mkResult());
    };
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    await runner.invoke(mkInput());
    expect(seen.provider).toBe('groq');
    expect(seen.model).toBe('llama-3.1-70b');
    expect(seen.policy).toBe('caution-ok');
  });
});

describe('createRealAgentRunner — event emission', () => {
  it('emits dispatcher:invoked + dispatcher:completed', async () => {
    const builder: AgentBuilder = () => stubAgent(mkResult({ finishReason: 'stop' }));
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    // v4.10 Slice 10.2b — assert on `name` (the original emission
    // identifier, preserved unchanged) rather than `kind` (now the
    // dotted taxonomy form, e.g. 'dispatcher.invoked').
    const events = runStore.listEvents(result.runId);
    const names = events.map((e) => e.name);
    expect(names).toContain('dispatcher:invoked');
    expect(names).toContain('dispatcher:completed');
    const invoked = JSON.parse(events.find((e) => e.name === 'dispatcher:invoked')!.payload);
    expect(invoked.model).toBe('llama3.2');
    expect(invoked.modelSource).toBe('persisted');
    expect(invoked.approvalPolicy).toBe('safe-only');
    expect(invoked.source).toBe('file');
    const completed = JSON.parse(events.find((e) => e.name === 'dispatcher:completed')!.payload);
    expect(completed.finishReason).toBe('stop');
  });

  it('forwards onToolCall hook to tool_call_started/completed events', async () => {
    let hooks: Parameters<AgentBuilder>[0]['hooks'] | null = null;
    const builder: AgentBuilder = (b) => {
      hooks = b.hooks;
      return stubAgent(mkResult());
    };
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    expect(hooks).not.toBeNull();
    // Fire the hooks the way AidenAgent does.
    hooks!.onToolCall(
      { id: 't', name: 'file_read', arguments: { path: '/x' } },
      'before',
    );
    hooks!.onToolCall(
      { id: 't', name: 'file_read', arguments: { path: '/x' } },
      'after',
      { id: 't', name: 'file_read', result: { ok: true } },
    );
    // v4.10 Slice 10.2b — assert on `name` (stable emitter id).
    const events = runStore.listEvents(result.runId);
    const names = events.map((e) => e.name);
    expect(names).toContain('tool_call_started');
    expect(names).toContain('tool_call_completed');
  });

  it('emits assistant_message carrying the agent\'s finalContent (the chat reply)', async () => {
    const builder: AgentBuilder = () =>
      stubAgent({ finishReason: 'stop', finalContent: 'Hello! How can I help?' } as unknown as AidenAgentResult);
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    const events = runStore.listEvents(result.runId);
    const reply = events.find((e) => e.name === 'assistant_message');
    expect(reply).toBeTruthy();
    expect(JSON.parse(reply!.payload).text).toBe('Hello! How can I help?');
  });

  it('emits a long assistant reply as exact replay-safe event chunks', async () => {
    const finalContent = `${'deterministic recovery '.repeat(360)}🙂 complete`;
    const builder: AgentBuilder = () =>
      stubAgent({ finishReason: 'stop', finalContent } as unknown as AidenAgentResult);
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());
    const replies = runStore.listEvents(result.runId).filter((event) => event.name === 'assistant_message');

    expect(replies.length).toBeGreaterThan(1);
    expect(replies.every((event) => !event.payloadTruncated)).toBe(true);
    expect(replies.map((event) => JSON.parse(event.payload).text).join('')).toBe(finalContent);
  });

  it('emits NO assistant_message when the agent produced no written text', async () => {
    const builder: AgentBuilder = () => stubAgent(mkResult({ finishReason: 'stop' }));
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    const events = runStore.listEvents(result.runId);
    expect(events.some((e) => e.name === 'assistant_message')).toBe(false);
  });
});

describe('createRealAgentRunner — failure paths', () => {
  it('rejects pre-turn when daily budget exhausted', async () => {
    // Pre-seed budget exhaustion via direct row insert.
    const today = new Date().toISOString().slice(0, 10);
    db.prepare(`INSERT INTO idempotency_keys
      (scope, key, fingerprint, response_json, status_code, created_at, expires_at)
      VALUES (?, ?, NULL, ?, 200, ?, ?)`).run(
      'daemon_budget', today, JSON.stringify({ used: 100 }), Date.now(), Date.now() + 86_400_000,
    );
    let builderCalled = false;
    const builder: AgentBuilder = () => { builderCalled = true; return stubAgent(mkResult()); };
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
      dailyBudget: 100,
    });
    const result = await runner.invoke(mkInput());
    expect(builderCalled).toBe(false);   // pre-turn gate rejected
    expect(result.finishReason).toBe('error');
    expect(result.error).toMatch(/trigger_quota/);
    const events = runStore.listEvents(result.runId);
    expect(events.some((e) => e.name === 'dispatcher:rejected')).toBe(true);
  });

  it('captures invocation error → finishReason: error', async () => {
    const builder: AgentBuilder = () => stubAgent(new Error('boom'));
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    expect(result.finishReason).toBe('error');
    expect(result.error).toMatch(/boom/);
    const events = runStore.listEvents(result.runId);
    const completed = events.find((e) => e.name === 'dispatcher:completed');
    expect(completed).toBeTruthy();
    const c = JSON.parse(completed!.payload);
    expect(c.finishReason).toBe('error');
    expect(c.invocationError).toMatch(/boom/);
  });

  it('builder throws → dispatcher:builder_failed run_event', async () => {
    const builder: AgentBuilder = () => { throw new Error('cannot construct agent'); };
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED,
    });
    const result = await runner.invoke(mkInput());
    expect(result.finishReason).toBe('error');
    expect(result.error).toMatch(/cannot construct agent/);
    const events = runStore.listEvents(result.runId);
    expect(events.some((e) => e.name === 'dispatcher:builder_failed')).toBe(true);
  });

  it('treats an unknown agent finish reason as failure rather than success', async () => {
    const jobEngine = createJobEngine({ db });
    const builder: AgentBuilder = () => stubAgent({
      finishReason: 'future_unhandled_reason',
      turnCount: 1,
      toolCallTrace: [],
    } as unknown as AidenAgentResult);
    const runner = createRealAgentRunner({
      db, runStore, jobEngine, taskStore: createTaskStore({ db }),
      agentBuilder: builder, persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());

    expect(result.finishReason).toBe('error');
    expect(runStore.get(result.runId)?.status).toBe('failed');
    const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    expect(job.status).toBe('failed');
    expect(job.terminalOutcome).not.toBe('verified');
  });

  it('preserves an interrupted turn as cancellation instead of failure or success', async () => {
    const jobEngine = createJobEngine({ db });
    const runner = createRealAgentRunner({
      db, runStore, jobEngine, taskStore: createTaskStore({ db }),
      agentBuilder: () => stubAgent({
        finishReason: 'interrupted', turnCount: 1, toolCallTrace: [],
      } as unknown as AidenAgentResult),
      persistedDefault: PERSISTED,
    });

    const result = await runner.invoke(mkInput());

    expect(result.finishReason).toBe('interrupted');
    const job = jobEngine.listJobs({ sessionId: 'trigger:file:t1:abc' })[0]!;
    expect(job.status).toBe('cancelled');
    expect(jobEngine.listAttempts(job.id)[0]?.status).toBe('cancelled');
  });

  it('a zero-iteration turn (turnCount 0) is NOT reported as verified-completed', async () => {
    // The agent returned finishReason 'stop' but ran ZERO iterations — no
    // provider call, empty finalContent. Reporting that as a clean, verified
    // completion confirms the shape of a turn that never happened; it must fail.
    const builder: AgentBuilder = () =>
      stubAgent({ finishReason: 'stop', turnCount: 0 } as unknown as AidenAgentResult);
    const taskStore = createTaskStore({ db });
    const runner = createRealAgentRunner({
      db, runStore, agentBuilder: builder, persistedDefault: PERSISTED, taskStore,
    });
    const result = await runner.invoke(mkInput());

    // Honest terminal — not a clean stop.
    expect(result.finishReason).toBe('error');
    expect(result.error).toMatch(/no_turn/);
    expect(runStore.get(result.runId)?.status).toBe('failed');

    const events = runStore.listEvents(result.runId);
    const completed = JSON.parse(events.find((e) => e.name === 'dispatcher:completed')!.payload);
    expect(completed.finishReason).toBe('error');

    // The verify verdict must NOT pass — never verified-completed for a no-op turn.
    const verified = events.find((e) => e.name === 'artifact_verified');
    expect(verified).toBeTruthy();
    const v = JSON.parse(verified!.payload);
    expect(v.outcome.kind).not.toBe('verified');   // evidence-typed: not a verified outcome
    expect(v.verdict).not.toBe('completed');
    expect(v.presentation).toMatchObject({ kind: 'failed', label: 'Failed', severity: 'error' });
  });
});
