/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import type { ToolHandler } from '../../../core/v4/toolRegistry';
import { truncatePreview } from '../../../core/v4/dryRun';
import { currentJobExecutionContext } from '../../../core/v4/daemon/jobExecutionContext';
import { automationParentFenceDigest } from '../../../core/v4/automation/controlAuthority';

export const automationStatusTool: ToolHandler = {
  schema: {
    name: 'automation_status',
    description:
      'Inspect Aiden Reliable Automations or preview a schedule. Use this for ordinary recurring, later, daily, or scheduled Aiden work. It is read-only and does not create anything.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['capabilities', 'list', 'inspect', 'history', 'preview'] },
        automation_id: { type: 'string', description: 'Exact automation identity for inspection or history.' },
        expression: { type: 'string', description: 'Cron, interval, or one-shot schedule expression for preview.' },
        timezone: { type: 'string', description: 'IANA timezone for preview.' },
      },
      required: ['action'],
    },
  },
  category: 'read',
  mutates: false,
  toolset: 'automation',
  riskTier: 'safe',
  async execute(args, ctx) {
    if (!ctx.automation) return { available: false, reason: 'Reliable Automations are unavailable in this execution context.' };
    const action = String(args.action ?? '');
    if (action === 'capabilities') {
      const snapshot = ctx.automation.snapshot();
      return { capability: snapshot.capability, scheduler: snapshot.scheduler };
    }
    if (action === 'list') {
      const snapshot = ctx.automation.snapshot();
      return {
        capability: snapshot.capability,
        scheduler: snapshot.scheduler,
        automations: snapshot.automations.slice(0, 50),
        attention: snapshot.attention.slice(0, 50),
      };
    }
    if (action === 'inspect' || action === 'history') {
      const automationId = String(args.automation_id ?? '').trim();
      if (!automationId) return { available: false, reason: 'Automation identity is required.' };
      const snapshot = ctx.automation.snapshot();
      if (action === 'inspect') {
        const automation = snapshot.automations.find((item) => item.automationId === automationId);
        return automation
          ? { automation, history: snapshot.history.filter((item) => item.automationId === automationId).slice(0, 50) }
          : { available: false, reason: `Automation not found: ${automationId}` };
      }
      return {
        automationId,
        history: snapshot.history.filter((item) => item.automationId === automationId).slice(0, 100),
      };
    }
    if (action === 'preview') {
      const expression = String(args.expression ?? '').trim();
      const timezone = String(args.timezone ?? '').trim();
      if (!expression || !timezone) return { available: false, reason: 'Schedule expression and IANA timezone are required.' };
      return { expression, timezone, instants: ctx.automation.preview({ expression, timezone, count: 5 }) };
    }
    return { available: false, reason: 'Unknown Reliable Automations status action.' };
  },
};

export const automationManageTool: ToolHandler = {
  schema: {
    name: 'automation_manage',
    description:
      'Create, enable, disable, run, or remove an Aiden Reliable Automation through the durable authority. Use only when the user explicitly asks to mutate an Aiden Automation. Removal preserves durable execution history. Do not use for a preview or for an explicit Windows Task Scheduler request.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'enable', 'disable', 'run_now', 'remove'] },
        automation_id: { type: 'string' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        trigger_kind: {
          type: 'string', enum: ['manual', 'schedule'],
          description: 'Use manual for an Automation that runs only when explicitly triggered. Use schedule for recurring or later work.',
        },
        expression: { type: 'string', description: 'Required only for a schedule trigger.' },
        timezone: { type: 'string', description: 'Required only for a schedule trigger.' },
      },
      required: ['action'],
    },
  },
  category: 'write',
  mutates: true,
  toolset: 'automation',
  riskTier: 'caution',
  buildPreview(args) {
    return {
      tool: 'automation_manage', args, riskTier: 'caution',
      sideEffects: [{
        type: 'app_control',
        action: `reliable-automation:${String(args.action ?? 'unknown')}`,
        target: String(args.automation_id ?? args.name ?? 'automation'),
      }],
      detectedRisks: [],
      summary: `Would ${String(args.action ?? 'change')} Reliable Automation ${truncatePreview(String(args.automation_id ?? args.name ?? ''), 80)}`,
    };
  },
  async execute(args, ctx) {
    if (!ctx.automation) return { success: false, error: 'Reliable Automations are unavailable in this execution context.' };
    const action = String(args.action ?? '');
    if (action === 'create') {
      const name = String(args.name ?? '').trim();
      const prompt = String(args.prompt ?? '').trim();
      const expression = String(args.expression ?? '').trim();
      const timezone = String(args.timezone ?? '').trim();
      const requestedTrigger = String(args.trigger_kind ?? '').trim();
      const manual = requestedTrigger === 'manual'
        || (!requestedTrigger && (!expression || expression.toLowerCase() === 'manual'));
      if (!name || !prompt) {
        return { success: false, error: 'Name and prompt are required.' };
      }
      if (!manual && (!expression || !timezone)) {
        return { success: false, error: 'Schedule expression and IANA timezone are required for a schedule trigger.' };
      }
      return ctx.automation.create({
        name: name.slice(0, 256), createdBy: 'local-user',
        action: { kind: 'prompt', prompt: prompt.slice(0, 100_000) },
        trigger: manual
          ? { kind: 'manual' }
          : { kind: 'schedule', expression: expression.slice(0, 512), timezone: timezone.slice(0, 128) },
        policies: {
          misfire: { kind: 'run_once', maxAgeMs: 3_600_000 },
          overlap: 'skip', retry: { maxAttempts: 1 },
        },
        capabilities: [], credentialRefs: [], approval: { mode: 'policy' },
      });
    }
    const automationId = String(args.automation_id ?? '').trim();
    if (!automationId) return { success: false, error: 'Automation identity is required.' };
    if (action === 'enable') return ctx.automation.setEnabled(automationId, true);
    if (action === 'disable') return ctx.automation.setEnabled(automationId, false);
    if (action === 'run_now') {
      const parent = currentJobExecutionContext();
      const queued = ctx.automation.runNow(automationId, parent ? {
        jobId: parent.jobId,
        attemptId: parent.attemptId,
        generation: parent.generation,
        fenceTokenDigest: automationParentFenceDigest(parent.fenceToken),
      } : undefined);
      if (!parent) return queued;
      const requested = parent.engine.appendJobEvent({
        jobId: parent.jobId,
        attemptId: parent.attemptId,
        generation: parent.generation,
        type: 'automation.child_requested',
        payload: { automationId, triggerEventId: queued.triggerEventId, required: true },
        producer: parent.producer,
        idempotencyKey: `automation-child-requested:${queued.triggerEventId}`,
      });
      if (!requested.applied && !requested.duplicate) {
        return { ...queued, success: false, error: 'Automation trigger could not be bound to the active parent execution.' };
      }
      if (!queued.schedulerReady) {
        return { ...queued, success: false, error: 'Automation trigger was admitted, but its execution host is unavailable.' };
      }
      const outcome = await ctx.automation.waitForRun(queued.triggerEventId, {
        timeoutMs: 120_000,
        signal: parent.signal ?? ctx.signal,
      });
      const completed = outcome.settled
        && outcome.state === 'completed'
        && outcome.jobStatus === 'completed'
        && outcome.terminalOutcome !== 'verification_failed';
      return completed
        ? { ...queued, success: true, execution: outcome }
        : {
            ...queued,
            success: false,
            execution: outcome,
            error: outcome.settled
              ? `Automation child settled as ${outcome.terminalOutcome ?? outcome.jobStatus ?? outcome.state}.`
              : 'Automation child did not settle inside the reviewed wait bound.',
          };
    }
    if (action === 'remove') return ctx.automation.remove(automationId, 'local-user');
    return { success: false, error: 'Unknown Reliable Automations action.' };
  },
};
