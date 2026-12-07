import { it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runMigrations } from '../../../core/v4/daemon/db/migrations';
import { createJobEngine } from '../../../core/v4/daemon/jobEngine';
import { createRunStore } from '../../../core/v4/daemon/runStore';
import { createTriggerBus } from '../../../core/v4/daemon/triggerBus';
import { createWorkbenchJobCommands } from '../../../core/v4/workbench/jobCommands';
import { startWorkbenchBridge } from '../../../core/v4/workbench/bridgeServer';
import { WorkbenchContinuationStore, emptyTaskDraft } from '../../../core/v4/workbench/continuationStore';

it('restores progress through the authenticated bridge and consumes it once through normal Job admission', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiden-continuation-bridge-'));
  let db = new Database(path.join(dir, 'jobs.sqlite'));
  runMigrations(db);
  db.prepare('INSERT INTO daemon_instances (instance_id,pid,hostname,started_at,last_heartbeat,version) VALUES (?,?,?,?,?,?)')
    .run('continuation-test', process.pid, 'test', Date.now(), Date.now(), '4.21.2');
  const start = () => {
    const jobs = createJobEngine({ db }), runs = createRunStore({ db });
    const commands = createWorkbenchJobCommands({ db, jobEngine: jobs, runStore: runs,
      triggerBus: createTriggerBus({ db }), instanceId: 'continuation-test', workspacePath: dir,
      resolveModelBinding: () => ({ provider: 'fixture', model: 'fixture', source: 'default' }) });
    return startWorkbenchBridge({ reader: runs, enqueue: commands.enqueue, jobs, workspacePath: dir, port: 0,
      token: 'owned-test-token', continuation: new WorkbenchContinuationStore(db, dir) });
  };
  let bridge = await start();
  const call = (route: string, method = 'GET', body?: unknown, token = 'owned-test-token') => fetch(`http://127.0.0.1:${bridge.port}${route}`, {
    method, headers: { 'x-workbench-token': token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  try {
    expect((await call('/api/workbench/continuation', 'GET', undefined, 'wrong-token')).status).toBe(401);
    const saved = await (await call('/api/workbench/continuation', 'PUT', { sessionId: 'owned-session', expectedRevision: 0,
      draft: { ...emptyTaskDraft(), text: 'Explain the owned fixture', step: 3, flow: 'full', fullSetupStep: 4 } })).json();
    expect(saved.revision).toBe(1);
    await bridge.close(); db.close();
    db = new Database(path.join(dir, 'jobs.sqlite')); bridge = await start();
    expect((await (await call('/api/workbench/continuation')).json()).record).toEqual(saved);
    const request = { sessionId: saved.sessionId, idempotencyKey: saved.requestKey, message: saved.text, executionMode: 'chat', continuation: true };
    expect((await call('/api/tasks', 'POST', request, 'wrong-token')).status).toBe(401);
    expect(new WorkbenchContinuationStore(db, dir).read()?.text).toBe(saved.text);
    const admitted = await (await call('/api/tasks', 'POST', request)).json();
    expect(admitted.accepted).toBe(true);
    expect(admitted.job_id).toBeTruthy();
    const consumed = (await (await call('/api/workbench/continuation')).json()).record;
    expect(consumed.text).toBe('');
    expect(consumed.admission.jobId).toBe(admitted.job_id);
    expect((await call('/api/tasks', 'POST', request)).ok).toBe(false);
    expect(createJobEngine({ db }).listJobs()).toHaveLength(1);
    expect((await call('/api/workbench/continuation', 'PUT', { sessionId: saved.sessionId, expectedRevision: saved.revision,
      draft: { ...emptyTaskDraft(), text: 'stale old text' } })).status).toBe(409);
    expect(createJobEngine({ db }).listJobs()).toHaveLength(1);
  } finally { await bridge.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
