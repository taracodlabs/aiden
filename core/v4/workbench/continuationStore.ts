/** Copyright (c) 2026 Shiva Deore (Taracod). Licensed under AGPL-3.0. */
import type Database from 'better-sqlite3';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';

export interface PendingTaskDraft {
  text: string;
  attachmentIds: string[];
  mode: 'auto' | 'chat' | 'work';
  step: number;
  fullSetupStep: number;
  flow: 'guided' | 'full';
  onboardingComplete: boolean;
}
export interface TaskContinuation extends PendingTaskDraft {
  sessionId: string;
  revision: number;
  requestKey: string;
  updatedAt: number;
  admission: { jobId: string; attemptId: string; runId: number } | null;
}
export const emptyTaskDraft = (): PendingTaskDraft => ({ text: '', attachmentIds: [], mode: 'auto',
  step: 0, fullSetupStep: 0, flow: 'guided', onboardingComplete: false });

function validate(input: PendingTaskDraft) {
  if (!input || typeof input.text !== 'string' || input.text.length > 32_000
    || !Array.isArray(input.attachmentIds) || input.attachmentIds.length > 20
    || input.attachmentIds.some(id => typeof id !== 'string' || !id || id.length > 256)
    || !['auto', 'chat', 'work'].includes(input.mode) || !['guided', 'full'].includes(input.flow)
    || !Number.isInteger(input.step) || input.step < 0 || input.step > 3
    || !Number.isInteger(input.fullSetupStep) || input.fullSetupStep < 0 || input.fullSetupStep > 6
    || typeof input.onboardingComplete !== 'boolean') throw new Error('Invalid pending task');
}

/** Passive local progress only. Never stores credentials, permissions or executable callbacks.
 * Uses the daemon database, so consuming a draft and normal Job admission commit together. */
export class WorkbenchContinuationStore {
  private readonly scope: string;
  constructor(private readonly db: Database.Database, workspaceRoot: string) {
    this.scope = createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex');
    db.exec(`CREATE TABLE IF NOT EXISTS workbench_continuations (
      scope TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(scope, session_id)
    )`);
  }
  read(sessionId?: string): TaskContinuation | null {
    const row = (sessionId
      ? this.db.prepare('SELECT record FROM workbench_continuations WHERE scope=? AND session_id=?').get(this.scope, sessionId)
      : this.db.prepare('SELECT record FROM workbench_continuations WHERE scope=? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(this.scope)
    ) as { record: string } | undefined;
    return row ? JSON.parse(row.record) : null;
  }
  save(sessionId: string, expectedRevision: number, draft: PendingTaskDraft): TaskContinuation {
    if (!sessionId?.trim() || sessionId.length > 256 || !Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error('Invalid continuation identity');
    validate(draft);
    return this.db.transaction(() => {
      const old = this.read(sessionId);
      if ((old?.revision ?? 0) !== expectedRevision) throw new Error('Pending task changed in another window. Reload before editing.');
      const unchanged = old && !old.admission && old.text === draft.text && old.mode === draft.mode
        && JSON.stringify(old.attachmentIds) === JSON.stringify(draft.attachmentIds);
      const next: TaskContinuation = { text: draft.text, attachmentIds: [...draft.attachmentIds], mode: draft.mode,
        step: draft.step, fullSetupStep: draft.fullSetupStep, flow: draft.flow, onboardingComplete: draft.onboardingComplete,
        sessionId, revision: expectedRevision + 1,
        requestKey: unchanged ? old.requestKey : randomUUID(), updatedAt: Date.now(), admission: null };
      this.write(next);
      return next;
    })();
  }
  private write(record: TaskContinuation) {
    this.db.prepare(`INSERT INTO workbench_continuations VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope,session_id) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at, record=excluded.record`)
      .run(this.scope, record.sessionId, record.revision, record.updatedAt, JSON.stringify(record));
  }
  /** Normal enqueuer remains the sole owner of execution and approval policy. */
  admit<T extends { jobId?: string; attemptId?: string; runId?: number }>(input: {
    sessionId: string; requestKey: string; text: string; attachmentIds: string[]; mode: 'chat' | 'work';
  }, enqueue: () => T): T {
    return this.db.transaction(() => {
      const current = this.read(input.sessionId);
      if (!current || current.requestKey !== input.requestKey || current.admission
        || current.text.trim() !== input.text.trim() || (current.mode !== 'auto' && current.mode !== input.mode)
        || JSON.stringify(current.attachmentIds) !== JSON.stringify(input.attachmentIds)) {
        throw new Error('Pending task changed or was already submitted. Reopen its history before retrying.');
      }
      const result = enqueue();
      if (!result.jobId || !result.attemptId || typeof result.runId !== 'number') throw new Error('Task admission was not confirmed');
      this.write({ ...current, text: '', attachmentIds: [], onboardingComplete: true,
        revision: current.revision + 1, updatedAt: Date.now(),
        admission: { jobId: result.jobId, attemptId: result.attemptId, runId: result.runId } });
      return result;
    })();
  }
}
