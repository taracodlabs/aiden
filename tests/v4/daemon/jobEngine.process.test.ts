/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../../core/v4/daemon/db/migrations';
import { createJobEngine } from '../../../core/v4/daemon/jobEngine';

type WorkerMessage = { type: string; result?: Record<string, unknown>; error?: string };

const fixtureSource = resolve(__dirname, '../harness/jobEngineProcessFixture.ts');
const dependencies = resolve(__dirname, '../../../node_modules');
let fixtureDirectory: string;
let fixture: string;
let schemaTemplate: string;
let directory: string;
let dbPath: string;
let children: ChildProcess[];
const closedChildren = new WeakSet<ChildProcess>();
const trace = (stage: string, extra = {}) => {
  if (process.env.AIDEN_TEST_PROCESS_TRACE === '1') {
    console.log(JSON.stringify({ processFixture: stage, epochMs: Date.now(), ...extra }));
  }
};

function startWorker(payload: Record<string, unknown>): ChildProcess {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  trace('spawn.request', { action: payload.action });
  const child = fork(fixture, [dbPath, encoded], {
    execArgv: [],
    env: { ...process.env, NODE_PATH: [dependencies, process.env.NODE_PATH].filter(Boolean).join(delimiter) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', (value: WorkerMessage) => trace('ipc.' + value.type, { pid: child.pid }));
  child.once('spawn', () => trace('spawn.ready', { pid: child.pid }));
  child.once('exit', (code, signal) => trace('exit', { pid: child.pid, code, signal }));
  child.once('close', () => {
    closedChildren.add(child);
    trace('close', { pid: child.pid });
  });
  children.push(child);
  return child;
}

function message(child: ChildProcess, type: string): Promise<WorkerMessage> {
  return new Promise((resolveMessage, reject) => {
    let stderr = '';
    const onStderr = (chunk: Buffer): void => { stderr += String(chunk); };
    child.stderr?.on('data', onStderr);
    const onMessage = (value: unknown): void => {
      const parsed = value as WorkerMessage;
      if (parsed.type === 'error') {
        cleanup();
        reject(new Error(parsed.error ?? 'worker failed'));
        return;
      }
      if (parsed.type !== type) return;
      cleanup();
      resolveMessage(parsed);
    };
    const onExit = (code: number | null): void => {
      cleanup();
      reject(new Error(`worker exited before ${type} with code ${code}: ${stderr.trim()}`));
    };
    const cleanup = (): void => {
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.stderr?.off('data', onStderr);
    };
    trace('ipc.wait', { type, pid: child.pid });
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (closedChildren.has(child)) return Promise.resolve();
  return new Promise<void>((resolveExit) => {
    const onClose = (): void => {
      closedChildren.add(child);
      resolveExit();
    };
    child.once('close', onClose);
    if (closedChildren.has(child)) {
      child.off('close', onClose);
      resolveExit();
    }
  });
}

function seed(): { jobId: string; attemptId: string } {
  const db = new Database(dbPath);
  const now = Date.now();
  db.prepare(
    `INSERT INTO daemon_instances
       (instance_id, pid, hostname, started_at, last_heartbeat, version)
     VALUES ('process_instance', 1, 'localhost', ?, ?, '4.15.1')`,
  ).run(now, now);
  const admitted = createJobEngine({ db }).submitJob({
    entryPoint: 'process-test',
    source: 'process-test',
    sessionId: 'process-session',
    instanceId: 'process_instance',
    idempotencyNamespace: 'process-test',
    idempotencyKey: 'process-job',
    requestFingerprint: 'process-fingerprint',
    goal: 'Exercise process-level lease arbitration',
  });
  db.close();
  trace('db.admitted');
  return admitted;
}

beforeAll(async () => {
  // Compile once so each new process exercises SQLite and IPC without paying for TypeScript transpilation.
  fixtureDirectory = mkdtempSync(join(tmpdir(), 'aiden-job-process-fixture-'));
  fixture = join(fixtureDirectory, 'worker.cjs');
  // Each test gets a pristine database. Migration coverage lives in the migration suites.
  schemaTemplate = join(fixtureDirectory, 'schema.db');
  // Build the schema with native SQLite without committing every migration to disk.
  // The serialized database is copied to disk before any Job or subprocess starts.
  const schema = new Database(':memory:');
  try {
    trace('db.migration.start');
    runMigrations(schema);
    writeFileSync(schemaTemplate, schema.serialize());
    trace('db.migration.done');
  } finally {
    schema.close();
  }
  await build({
    entryPoints: [fixtureSource],
    outfile: fixture,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    packages: 'external',
  });
});

afterAll(() => {
  if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  trace('test.start');
  directory = mkdtempSync(join(tmpdir(), 'aiden-job-process-'));
  dbPath = join(directory, 'daemon.db');
  copyFileSync(schemaTemplate, dbPath);
  trace('db.template.copied');
  children = [];
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  await Promise.all(children.map(waitForExit));
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  trace('cleanup.done');
});

describe('Job engine process arbitration', () => {
  it('allows exactly one of two real processes to claim an Attempt', async () => {
    const admitted = seed();
    const first = startWorker({ action: 'claim', attemptId: admitted.attemptId, ownerId: 'process_a' });
    const second = startWorker({ action: 'claim', attemptId: admitted.attemptId, ownerId: 'process_b' });
    await Promise.all([message(first, 'ready'), message(second, 'ready')]);
    const results = [message(first, 'result'), message(second, 'result')];
    first.send('go');
    second.send('go');

    const resolved = (await Promise.all(results)).map((entry) => entry.result);
    expect(resolved.filter((entry) => entry?.acquired === true)).toHaveLength(1);
    expect(resolved.filter((entry) => entry?.conflict === 'lease_held')).toHaveLength(1);
  });

  it('rejects a late result from a real process after another process reclaims the lease', async () => {
    const admitted = seed();
    const base = Date.now();
    const stale = startWorker({
      action: 'claim_then_write', attemptId: admitted.attemptId,
      ownerId: 'process_stale', ttlMs: 10, now: base,
    });
    const staleClaim = await message(stale, 'claimed');
    expect(staleClaim.result?.acquired).toBe(true);

    const recoveryDb = new Database(dbPath);
    const recovery = createJobEngine({ db: recoveryDb }).recoverExpiredAttempts({
      now: base + 11,
      instanceId: 'process_instance',
      producer: 'process-recovery',
      maxCrashes: 3,
    })[0]!;
    recoveryDb.close();
    const current = startWorker({
      action: 'claim', attemptId: recovery.recoveryAttemptId!,
      ownerId: 'process_current', ttlMs: 30_000, now: base + 11,
    });
    await message(current, 'ready');
    const currentResult = message(current, 'result');
    current.send('go');
    expect((await currentResult).result).toMatchObject({ acquired: true, generation: 2 });

    const lateResult = message(stale, 'result');
    stale.send('write');
    expect((await lateResult).result).toMatchObject({ applied: false, conflict: 'terminal_state' });
  });

  it('recovers a crashed process into a new Attempt after reopening the database', async () => {
    const admitted = seed();
    const base = Date.now();
    const crashing = startWorker({
      action: 'claim_and_crash', attemptId: admitted.attemptId,
      ownerId: 'process_crash', ttlMs: 10, now: base,
    });
    const exited = waitForExit(crashing);
    const claim = await message(crashing, 'claimed');
    expect(claim.result).toMatchObject({
      lease: { acquired: true, generation: 1 },
      started: { applied: true },
    });
    await exited;

    const recovering = startWorker({
      action: 'recover', attemptId: admitted.attemptId,
      ownerId: 'process_instance', now: base + 11,
    });
    const recovered = await message(recovering, 'result');
    expect(recovered.result?.recovered).toEqual([expect.objectContaining({
      jobId: admitted.jobId,
      expiredAttemptId: admitted.attemptId,
      recoveryAttemptId: expect.stringMatching(/^attempt_/),
    })]);

    const reopened = new Database(dbPath);
    const engine = createJobEngine({ db: reopened });
    expect(engine.getJob(admitted.jobId)).toMatchObject({ status: 'recovering' });
    expect(engine.listAttempts(admitted.jobId)).toEqual([
      expect.objectContaining({ id: admitted.attemptId, status: 'crashed', generation: 1 }),
      expect.objectContaining({ status: 'queued', generation: 2, recoveryOfAttemptId: admitted.attemptId }),
    ]);
    reopened.close();
  });

  it.each([
    { mutates: false, expectedDecision: 'retry', expectedJobStatus: 'recovering', expectedAttempts: 2 },
    { mutates: true, expectedDecision: 'ask_user', expectedJobStatus: 'blocked', expectedAttempts: 1 },
  ])('recovers conservatively after a real process crashes during tool execution ($expectedDecision)', async ({
    mutates, expectedDecision, expectedJobStatus, expectedAttempts,
  }) => {
    const admitted = seed();
    const base = Date.now();
    const crashing = startWorker({
      action: 'start_tool_and_crash',
      jobId: admitted.jobId,
      attemptId: admitted.attemptId,
      toolCallId: mutates ? 'tool_process_write' : 'tool_process_read',
      mutates,
      ownerId: 'process_tool_crash',
      ttlMs: 10,
      now: base,
    });
    const exited = waitForExit(crashing);
    const started = await message(crashing, 'tool_started');
    expect(started.result).toMatchObject({
      lease: { acquired: true, generation: 1 },
      attempt: { applied: true },
      prepared: { applied: true },
      started: { applied: true },
    });
    await exited;

    const recovering = startWorker({
      action: 'recover', attemptId: admitted.attemptId,
      ownerId: 'process_instance', now: base + 11,
    });
    const recovered = await message(recovering, 'result');
    expect(recovered.result?.recovered).toEqual([expect.objectContaining({
      jobId: admitted.jobId,
      expiredAttemptId: admitted.attemptId,
      decision: expectedDecision,
    })]);

    const reopened = new Database(dbPath);
    const engine = createJobEngine({ db: reopened });
    expect(engine.getJob(admitted.jobId)?.status).toBe(expectedJobStatus);
    expect(engine.listAttempts(admitted.jobId)).toHaveLength(expectedAttempts);
    if (mutates) {
      expect(engine.getAttempt(admitted.attemptId)?.status).toBe('unknown');
    } else {
      expect(engine.listAttempts(admitted.jobId)[1]).toMatchObject({
        status: 'queued', generation: 2, recoveryOfAttemptId: admitted.attemptId,
      });
    }
    reopened.close();
  });

  it('allocates unique replayable Job event sequences under concurrent process writes', async () => {
    const admitted = seed();
    const db = new Database(dbPath);
    const engine = createJobEngine({ db });
    const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'event_owner', ttlMs: 30_000 });
    db.close();

    const first = startWorker({
      action: 'prepare_tool', jobId: admitted.jobId, attemptId: admitted.attemptId,
      generation: lease.generation, fenceToken: lease.fenceToken, toolCallId: 'tool_process_a',
    });
    const second = startWorker({
      action: 'prepare_tool', jobId: admitted.jobId, attemptId: admitted.attemptId,
      generation: lease.generation, fenceToken: lease.fenceToken, toolCallId: 'tool_process_b',
    });
    await Promise.all([message(first, 'ready'), message(second, 'ready')]);
    const results = [message(first, 'result'), message(second, 'result')];
    first.send('go');
    second.send('go');
    expect((await Promise.all(results)).map((entry) => entry.result?.applied)).toEqual([true, true]);

    const reopened = new Database(dbPath);
    const replay = createJobEngine({ db: reopened }).listEvents(admitted.jobId, 0);
    const sequences = replay.map((event) => event.jobSequence);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    const cursor = sequences.at(-2) ?? 0;
    expect(createJobEngine({ db: reopened }).listEvents(admitted.jobId, cursor).map((event) => event.jobSequence))
      .toEqual(sequences.filter((sequence) => sequence > cursor));
    reopened.close();
  });
});
