/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * Workbench Phase 1 — the read-only event-stream bridge.
 *
 * Proves a browser (here, a raw SSE client) receives (a) the ordered REPLAY of a
 * session's run_events, then (b) NEW events live as they are written — including
 * the artifact_verified verdict — all from the shared run store the CLI writes
 * to. No agent, no UI: just events flowing to a client.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { VERSION } from '../../../core/version';
import { runMigrations } from '../../../core/v4/daemon/db/migrations';
import { createRunStore } from '../../../core/v4/daemon/runStore';
import { createJobEngine } from '../../../core/v4/daemon/jobEngine';
import { startWorkbenchBridge, type WorkbenchBridge } from '../../../core/v4/workbench/bridgeServer';

// ── A tiny SSE client: connects, parses frames, lets tests await events ───────
interface SseFrame { id?: string; event?: string; data: any }

function sseClient(port: number, path: string): {
  frames: SseFrame[];
  waitFor: (pred: (f: SseFrame) => boolean, ms?: number) => Promise<SseFrame>;
  close: () => void;
} {
  const frames: SseFrame[] = [];
  const waiters: Array<{ pred: (f: SseFrame) => boolean; resolve: (f: SseFrame) => void }> = [];
  let buf = '';
  const req = http.get(
    { host: '127.0.0.1', port, path, headers: { Accept: 'text/event-stream' } },
    (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (raw.startsWith(':')) continue;                 // keepalive comment
          const f: SseFrame = { data: undefined };
          for (const line of raw.split('\n')) {
            if (line.startsWith('id:')) f.id = line.slice(3).trim();
            else if (line.startsWith('event:')) f.event = line.slice(6).trim();
            else if (line.startsWith('data:')) {
              const d = line.slice(5).trim();
              try { f.data = JSON.parse(d); } catch { f.data = d; }
            }
          }
          if (f.data !== undefined) {
            frames.push(f);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(f)) { waiters[i].resolve(f); waiters.splice(i, 1); }
            }
          }
        }
      });
    },
  );
  req.on('error', () => { /* closed by test */ });
  return {
    frames,
    waitFor: (pred, ms = 3000) => new Promise<SseFrame>((resolve, reject) => {
      const hit = frames.find(pred);
      if (hit) { resolve(hit); return; }
      const t = setTimeout(() => reject(new Error('SSE waitFor timeout')), ms);
      waiters.push({ pred, resolve: (f) => { clearTimeout(t); resolve(f); } });
    }),
    close: () => req.destroy(),
  };
}

let db: Database.Database;
let runStore: ReturnType<typeof createRunStore>;
let runId: number;
let bridge: WorkbenchBridge;
const SESSION = 'sess-workbench';

function emit(name: string, kind: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}): number {
  return runStore.emitEventRich({ runId, sessionId: SESSION, category: 'test', kind, name, payload, ...extra });
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(
    `INSERT INTO daemon_instances (instance_id, pid, hostname, started_at, last_heartbeat, version)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('inst-1', 1, 'h', Date.now(), Date.now(), '4.14.5');
  runStore = createRunStore({ db });
  runId = runStore.create({ sessionId: SESSION, instanceId: 'inst-1', status: 'running' });
  bridge = await startWorkbenchBridge({ reader: runStore, port: 0, pollMs: 30 });
});

afterEach(async () => {
  await bridge.close();
  try { db.close(); } catch { /* noop */ }
});

describe('Workbench bridge — health + shape', () => {
  it('closes while an event stream client is still connected', async () => {
    const eventId = emit('ui_task_update', 'task.update', { step: 1 });
    const client = sseClient(bridge.port, '/api/events');
    await client.waitFor((frame) => Number(frame.id) === eventId);

    const closing = bridge.close();
    let timeout: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      closing.then(() => 'closed' as const),
      new Promise<'timed_out'>((resolve) => {
        timeout = setTimeout(() => resolve('timed_out'), 1_000);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (outcome === 'timed_out') client.close();
    await closing;

    expect(outcome).toBe('closed');
  });

  it('binds loopback and answers /api/health', async () => {
    const body = await new Promise<string>((resolve) => {
      http.get({ host: '127.0.0.1', port: bridge.port, path: '/api/health' }, (res) => {
        let b = ''; res.setEncoding('utf8'); res.on('data', (c) => (b += c)); res.on('end', () => resolve(b));
      });
    });
    expect(bridge.host).toBe('127.0.0.1');
    expect(JSON.parse(body)).toMatchObject({ ok: true, service: 'aiden-workbench-bridge', version: VERSION, readOnly: true });
  });

  it('rejects non-GET (read-only)', async () => {
    const code = await new Promise<number>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: bridge.port, path: '/api/health', method: 'POST' }, (res) => {
        res.resume(); resolve(res.statusCode ?? 0);
      });
      req.end();
    });
    expect(code).toBe(405);
  });
});

describe('Workbench bridge — ordered replay + live tail', () => {
  it('★ replays existing session events oldest-first by row id', async () => {
    const id1 = emit('ui_task_update', 'task.update', { step: 1 });
    const id2 = emit('tool_call_started', 'tool.call.started', { toolName: 'file_read' });
    const id3 = emit('tool_call_completed', 'tool.call.completed', { toolName: 'file_read', hasResult: true });

    const c = sseClient(bridge.port, `/api/sessions/${SESSION}/events`);
    await c.waitFor((f) => Number(f.id) === id3);
    expect(c.frames.map((f) => Number(f.id))).toEqual([id1, id2, id3]);   // ascending, no gaps
    c.close();
  });

  it('★ streams NEW events live after the replay', async () => {
    const id1 = emit('ui_task_update', 'task.update', { step: 1 });
    const c = sseClient(bridge.port, `/api/sessions/${SESSION}/events`);
    await c.waitFor((f) => Number(f.id) === id1);           // replay drained

    const idLive = emit('ui_task_done', 'task.done', { status: 'completed' });
    const live = await c.waitFor((f) => Number(f.id) === idLive);
    expect(live.data.name).toBe('ui_task_done');
    expect(live.data.payload).toEqual({ status: 'completed' });
    c.close();
  });

  it('★ carries the artifact_verified verdict (verified/unverified proof) to the client', async () => {
    const c = sseClient(bridge.port, `/api/sessions/${SESSION}/events`);
    const outcome = { kind: 'verified', handles: [{ tool: 'file_write', kind: 'path', value: '/x', verified: true }] };
    const idV = emit('artifact_verified', 'artifact.verified', { verdict: 'completed', outcome, handles: 2 });
    const ev = await c.waitFor((f) => Number(f.id) === idV);
    expect(ev.event).toBe('artifact_verified');             // SSE event name = emission name
    expect(ev.data.kind).toBe('artifact.verified');
    expect(ev.data.payload).toEqual({ verdict: 'completed', outcome, handles: 2 });
    c.close();
  });

  it('run-scoped endpoint streams the same rows for that run', async () => {
    const id1 = emit('cost_updated', 'status.cost', { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    const c = sseClient(bridge.port, `/api/runs/${runId}/events`);
    const ev = await c.waitFor((f) => Number(f.id) === id1);
    expect(ev.data.runId).toBe(runId);
    expect(ev.data.payload.totalTokens).toBe(15);
    c.close();
  });

  it('Last-Event-ID resume skips already-seen rows', async () => {
    const id1 = emit('ui_task_update', 'task.update', { step: 1 });
    const id2 = emit('ui_task_update', 'task.update', { step: 2 });
    const resumed = await new Promise<SseFrame>((resolve, reject) => {
      let buf = '';
      const req = http.get(
        { host: '127.0.0.1', port: bridge.port, path: `/api/sessions/${SESSION}/events`,
          headers: { Accept: 'text/event-stream', 'Last-Event-ID': String(id1) } },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
            const idx = buf.indexOf('\n\n');
            if (idx >= 0) {
              const raw = buf.slice(0, idx);
              const f: SseFrame = { data: undefined };
              for (const line of raw.split('\n')) {
                if (line.startsWith('id:')) f.id = line.slice(3).trim();
                else if (line.startsWith('data:')) { try { f.data = JSON.parse(line.slice(5).trim()); } catch { /* */ } }
              }
              req.destroy(); resolve(f);
            }
          });
        },
      );
      req.on('error', reject);
      setTimeout(() => { req.destroy(); reject(new Error('timeout')); }, 3000);
    });
    expect(Number(resumed.id)).toBe(id2);                   // id1 skipped, first frame is id2
  });
});

// ── The dashboard page + the browser feed ────────────────────────────────────

function httpGet(port: number, path: string, headers: Record<string, string> = {}): Promise<{
  status: number; contentType: string; cacheControl: string; body: string;
}> {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        contentType: String(res.headers['content-type'] ?? ''),
        cacheControl: String(res.headers['cache-control'] ?? ''),
        body: b,
      }));
    });
  });
}

describe('Workbench dashboard shell + feed', () => {
  it('GET / serves the dark dashboard SHELL (sidebar + feed, not JSON)', async () => {
    const { status, contentType, body } = await httpGet(bridge.port, '/');
    expect(status).toBe(200);
    expect(contentType).toMatch(/text\/html/);
    expect(body).toContain('<title>Aiden Workbench');
    expect(body).toContain('#FF6B35');                      // the orange identity
    expect(body).toContain('class="sidebar"');              // the single-column shell
    expect(body).toContain('id="sessions"');                // recent-sessions list
    expect(body).toContain("fetch('/api/sessions')");       // sidebar data source
    expect(body).toContain("connect('/api/events'");        // live feed wired
    expect(body).not.toContain('"ok":true');                // it's the page, not the health JSON
  });

  it('★ GET /api/events streams recent events as UNNAMED message frames (name is in data)', async () => {
    const c = sseClient(bridge.port, '/api/events');
    const idV = emit('artifact_verified', 'artifact.verified', { verdict: 'completed', outcome: { kind: 'verified', handles: [{ tool: 'file_write', kind: 'path', value: '/x', verified: true }] }, handles: 1 });
    const f = await c.waitFor((x) => Number(x.id) === idV);
    expect(f.event).toBeUndefined();                        // no SSE event name → one onmessage handles all
    expect(f.data.name).toBe('artifact_verified');
    expect(f.data.payload.outcome.kind).toBe('verified');
    c.close();
  });

  it('GET /api/sessions returns the readable session list when a lister is wired', async () => {
    const stub = { listSessions: () => [{ id: 'sess-A', label: 'fix the parser', lastActive: 123, provider: 'anthropic', model: 'x' }] };
    const b2 = await startWorkbenchBridge({ reader: runStore, sessions: stub, port: 0, pollMs: 30 });
    const { status, body } = await httpGet(b2.port, '/api/sessions');
    expect(status).toBe(200);
    const list = JSON.parse(body);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'sess-A', label: 'fix the parser' });   // label, never the raw id
    await b2.close();
  });

  it('GET /api/sessions returns [] when no lister is wired', async () => {
    const { status, body } = await httpGet(bridge.port, '/api/sessions');
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual([]);
  });
});

// ── The write path — token-gated POST /api/tasks ─────────────────────────────

function httpPost(port: number, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } },
      (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b })); },
    );
    req.write(data); req.end();
  });
}

describe('Workbench write path — token-gated POST /api/tasks', () => {
  const TOKEN = 'secret-token-abc123';
  function withWrite(sent: Array<{ message: string; sessionId?: string }>) {
    const enqueue = { enqueue: (t: { message: string; sessionId?: string }) => { sent.push(t); return { accepted: true, triggerEventId: 7 }; } };
    return startWorkbenchBridge({ reader: runStore, enqueue, token: TOKEN, port: 0, pollMs: 30 });
  }

  it('★ rejects a write with NO token (401); enqueue NOT called', async () => {
    const sent: Array<{ message: string }> = []; const b = await withWrite(sent);
    const r = await httpPost(b.port, '/api/tasks', { message: 'do a thing' });
    expect(r.status).toBe(401);
    expect(sent).toHaveLength(0);
    await b.close();
  });

  it('rejects a write with a WRONG token (401)', async () => {
    const sent: Array<{ message: string }> = []; const b = await withWrite(sent);
    const r = await httpPost(b.port, '/api/tasks', { message: 'x' }, { 'x-workbench-token': 'nope' });
    expect(r.status).toBe(401);
    expect(sent).toHaveLength(0);
    await b.close();
  });

  it('★ WITH the token, enqueues the task onto the job path (202)', async () => {
    const sent: Array<{ message: string; sessionId?: string }> = []; const b = await withWrite(sent);
    const r = await httpPost(b.port, '/api/tasks', { message: 'read the readme' }, { 'x-workbench-token': TOKEN });
    expect(r.status).toBe(202);
    expect(JSON.parse(r.body)).toMatchObject({ accepted: true, triggerEventId: 7 });
    expect(sent).toEqual([{ message: 'read the readme', sessionId: undefined }]);
    await b.close();
  });

  it('★ strips bracketed-paste markers at the ingest boundary; multi-line preserved (B4)', async () => {
    const sent: Array<{ message: string; sessionId?: string }> = []; const b = await withWrite(sent);
    // A pasted, MULTI-LINE message carrying ESC[200~ / ESC[201~ plus an
    // ESC-stripped `[200~` leftover — the exact shape that leaked into stored
    // session labels.
    const pasted = '\x1b[200~line one\nline two\x1b[201~[200~ tail';
    const r = await httpPost(b.port, '/api/tasks', { message: pasted }, { 'x-workbench-token': TOKEN });
    expect(r.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toBe('line one\nline two tail');   // markers gone, BOTH lines kept
    expect(sent[0].message).not.toMatch(/20[01]~/);
    await b.close();
  });

  it('rejects a cross-origin write even WITH the token (403)', async () => {
    const sent: Array<{ message: string }> = []; const b = await withWrite(sent);
    const r = await httpPost(b.port, '/api/tasks', { message: 'x' }, { 'x-workbench-token': TOKEN, Origin: 'http://evil.example.com' });
    expect(r.status).toBe(403);
    expect(sent).toHaveLength(0);
    await b.close();
  });

  it('write is DISABLED when no token is configured (503)', async () => {
    const r = await httpPost(bridge.port, '/api/tasks', { message: 'x' }, { 'x-workbench-token': 'anything' });
    expect(r.status).toBe(503);                              // beforeEach bridge has no token
  });

  it('the token is injected into the served page (placeholder replaced)', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, token: TOKEN, port: 0 });
    const { body } = await httpGet(b.port, '/');
    expect(body).toContain("window.__WB_TOKEN__ = '" + TOKEN + "'");
    expect(body).not.toContain('__WORKBENCH_TOKEN__');       // placeholder gone
    await b.close();
  });

  it('the page has the chat composer, posts to /api/tasks, and surfaces auto-denial', async () => {
    const { body } = await httpGet(bridge.port, '/');
    expect(body).toContain('id="composer"');
    expect(body).toContain("fetch('/api/tasks'");
    expect(body).toContain('x-workbench-token');
    expect(body).toContain('auto-denied');                   // clear "needs approval — auto-denied" surfacing
  });
});

// ── The steer path — token-gated POST /api/tasks/:runId/cancel ────────────────

describe('Workbench steer — token-gated POST /api/tasks/:runId/cancel', () => {
  const TOKEN = 'secret-token-abc123';
  const enq = { enqueue: () => ({ accepted: true, triggerEventId: 1 }) };
  function withCancel(calls: number[]) {
    const cancel = { cancel: (id: number) => { calls.push(id); return { accepted: true, runId: id }; } };
    return startWorkbenchBridge({ reader: runStore, enqueue: enq, cancel, token: TOKEN, port: 0, pollMs: 30 });
  }

  it('★ rejects a stop with NO token (401); canceller NOT called', async () => {
    const calls: number[] = []; const b = await withCancel(calls);
    const r = await httpPost(b.port, `/api/tasks/${runId}/cancel`, {});
    expect(r.status).toBe(401);
    expect(calls).toHaveLength(0);
    await b.close();
  });

  it('★ WITH the token, stops the run (202) and calls the canceller with the runId', async () => {
    const calls: number[] = []; const b = await withCancel(calls);
    const r = await httpPost(b.port, `/api/tasks/${runId}/cancel`, {}, { 'x-workbench-token': TOKEN });
    expect(r.status).toBe(202);
    expect(JSON.parse(r.body)).toMatchObject({ accepted: true, runId });
    expect(calls).toEqual([runId]);
    await b.close();
  });

  it('rejects a cross-origin stop even WITH the token (403)', async () => {
    const calls: number[] = []; const b = await withCancel(calls);
    const r = await httpPost(b.port, `/api/tasks/${runId}/cancel`, {}, { 'x-workbench-token': TOKEN, Origin: 'http://evil.example.com' });
    expect(r.status).toBe(403);
    expect(calls).toHaveLength(0);
    await b.close();
  });

  it('stop is DISABLED when no canceller is wired (503)', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, enqueue: enq, token: TOKEN, port: 0 });
    const r = await httpPost(b.port, `/api/tasks/${runId}/cancel`, {}, { 'x-workbench-token': TOKEN });
    expect(r.status).toBe(503);
    await b.close();
  });

  it('★ a real runStore-backed stop marks the run cancelled + surfaces task_cancelled in the feed', async () => {
    // The exact port `aiden web` wires: setStatus('cancelled') + a feed event.
    const canceller = {
      cancel: (id: number) => {
        runStore.setStatus(id, 'cancelled', { finishReason: 'stopped from workbench web' });
        runStore.emitEvent(id, 'task_cancelled', { source: 'workbench-web', reason: 'stopped from dashboard' });
        return { accepted: true, runId: id };
      },
    };
    const b = await startWorkbenchBridge({ reader: runStore, enqueue: enq, cancel: canceller, token: TOKEN, port: 0 });
    const r = await httpPost(b.port, `/api/tasks/${runId}/cancel`, {}, { 'x-workbench-token': TOKEN });
    expect(r.status).toBe(202);
    expect(runStore.get(runId)?.status).toBe('cancelled');   // durably stopped
    const evs = runStore.listEventsScoped({ scope: 'run_id', runId, limit: 100 });
    expect(evs.some((e) => e.kind === 'task_cancelled')).toBe(true);   // shown in the live feed
    await b.close();
  });

  it('the page has a Stop control that posts to /cancel', async () => {
    const { body } = await httpGet(bridge.port, '/');
    expect(body).toContain('id="composer-stop"');
    expect(body).toContain("'/api/tasks/' + encodeURIComponent(id) + '/cancel'");
    expect(body).toContain('task_cancelled');                // the feed renders the stop
  });
});

describe('Workbench durable input, pause, resume, and approval commands', () => {
  const TOKEN = 'durable-command-token';

  it('routes every command through its injected durable authority port', async () => {
    const calls: string[] = [];
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: TOKEN,
      input: {
        receive: (id, content, key) => {
          calls.push(`input:${id}:${content}:${key}`);
          return { accepted: true, runId: id, inputId: 'input_exact' };
        },
      },
      control: {
        pause: (id, key) => {
          calls.push(`pause:${id}:${key}`);
          return { accepted: true, applied: false, runId: id, controlId: 'pause_exact' };
        },
        resume: (id, key) => {
          calls.push(`resume:${id}:${key}`);
          return { accepted: true, runId: id, attemptId: 'attempt_new', generation: 2 };
        },
      },
      approval: {
        decide: (id, decision) => {
          calls.push(`approval:${id}:${decision}`);
          return { accepted: true, approvalId: id, state: decision };
        },
      },
      port: 0,
    });
    const headers = { 'x-workbench-token': TOKEN };

    expect((await httpPost(b.port, `/api/tasks/${runId}/input`, {
      message: 'next exact input', idempotencyKey: 'input-key',
    }, headers)).status).toBe(202);
    expect((await httpPost(b.port, `/api/tasks/${runId}/pause`, {
      idempotencyKey: 'pause-key',
    }, headers)).status).toBe(202);
    expect((await httpPost(b.port, `/api/tasks/${runId}/resume`, {
      idempotencyKey: 'resume-key',
    }, headers)).status).toBe(202);
    expect((await httpPost(b.port, '/api/approvals/approval_exact/decision', {
      decision: 'approved',
    }, headers)).status).toBe(202);

    expect(calls).toEqual([
      `input:${runId}:next exact input:input-key`,
      `pause:${runId}:pause-key`,
      `resume:${runId}:resume-key`,
      'approval:approval_exact:approved',
    ]);
    await b.close();
  });

  it('does not treat ordinary input as an approval decision', async () => {
    const approvals: string[] = [];
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: TOKEN,
      input: { receive: (id) => ({ accepted: true, runId: id, inputId: 'input_yes' }) },
      approval: {
        decide: (id, decision) => {
          approvals.push(`${id}:${decision}`);
          return { accepted: true, approvalId: id, state: decision };
        },
      },
      port: 0,
    });
    const response = await httpPost(b.port, `/api/tasks/${runId}/input`, { message: 'yes' }, {
      'x-workbench-token': TOKEN,
    });
    expect(response.status).toBe(202);
    expect(approvals).toEqual([]);
    await b.close();
  });
});

describe('Workbench provider setup bridge', () => {
  it('keeps management token-gated and never returns submitted credentials', async () => {
    const calls: Array<{ command: string; value: unknown }> = [];
    const providerSetup = {
      snapshot: async (sessionId?: string) => ({
        providers: [{
          id: 'openai', label: 'OpenAI', authKinds: ['api_key'], configured: false,
          connected: false, models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
        }],
        current: { providerId: 'openai', modelId: 'gpt-5.4', source: sessionId ? 'session' : 'default' },
      }),
      connectApiKey: async (input: unknown) => {
        if ((input as { credential?: string }).credential === 'unpatterned_private_value') {
          throw new Error('Provider rejected unpatterned_private_value');
        }
        calls.push({ command: 'connect', value: input });
        return { providerId: 'openai', connected: true, tested: true };
      },
      replaceCredential: async () => ({ providerId: 'openai', connected: true, tested: true }),
      test: async () => ({ providerId: 'openai', connected: true, tested: true }),
      disconnect: async () => ({ providerId: 'openai', connected: false }),
      refreshModels: async () => ({ providerId: 'openai', models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] }),
      startOAuth: async () => ({ id: 'auth_1', providerId: 'chatgpt-plus', state: 'pending' }),
      authSession: () => null,
      setSessionModel: async (input: unknown) => {
        calls.push({ command: 'session', value: input });
        return { providerId: 'openai', modelId: 'gpt-5.4', source: 'session' };
      },
      setDefaultModel: async (input: unknown) => {
        calls.push({ command: 'default', value: input });
        return { providerId: 'openai', modelId: 'gpt-5.4', source: 'default' };
      },
    };
    const managed = await startWorkbenchBridge({
      reader: runStore, port: 0, pollMs: 30, token: 'workbench-local-token',
      providerSetup: providerSetup as any,
      coding: {
        configure: async (input: unknown) => {
          calls.push({ command: 'coding', value: input });
          return { ready: true, state: 'ready', model: 'gpt-coding-exact' };
        },
      } as any,
    });
    try {
      expect((await httpGet(managed.port, '/api/providers?sessionId=session-a')).status).toBe(401);
      const projected = await httpGet(managed.port, '/api/providers?sessionId=session-a', {
        'x-workbench-token': 'workbench-local-token',
      });
      expect(projected.status).toBe(200);
      expect(JSON.parse(projected.body).current).toMatchObject({ source: 'session' });

      const connected = await httpPost(managed.port, '/api/providers/openai/connect', {
        modelId: 'gpt-5.4', credential: 'provider_private_value',
      }, { 'x-workbench-token': 'workbench-local-token' });
      expect(connected.status).toBe(200);
      expect(connected.body).not.toContain('provider_private_value');
      expect(calls).toContainEqual({
        command: 'connect',
        value: { providerId: 'openai', modelId: 'gpt-5.4', credential: 'provider_private_value' },
      });
      const rejected = await httpPost(managed.port, '/api/providers/openai/connect', {
        modelId: 'gpt-5.4', credential: 'unpatterned_private_value',
      }, { 'x-workbench-token': 'workbench-local-token' });
      expect(rejected.status).toBe(400);
      expect(rejected.body).toContain('[redacted]');
      expect(rejected.body).not.toContain('unpatterned_private_value');

      expect((await httpPost(managed.port, '/api/providers/model/session', {
        sessionId: 'session-a', providerId: 'openai', modelId: 'gpt-5.4',
      }, { 'x-workbench-token': 'workbench-local-token' })).status).toBe(200);
      expect((await httpPost(managed.port, '/api/providers/model/default', {
        providerId: 'openai', modelId: 'gpt-5.4',
      }, { 'x-workbench-token': 'workbench-local-token' })).status).toBe(200);
      expect((await httpPost(managed.port, '/api/coding/configure', {
        model: 'gpt-coding-exact',
      }, { 'x-workbench-token': 'workbench-local-token' })).status).toBe(200);
      expect(calls.map((item) => item.command)).toEqual(['connect', 'session', 'default', 'coding']);
    } finally {
      await managed.close();
    }
  });
});

describe('Workbench attachment and artifact mediation', () => {
  const TOKEN = 'file-bridge-token';

  it('admits only uploaded attachment identities and places trusted references in durable input', async () => {
    const enqueued: string[] = [];
    const stored = new Map<string, { id: string; name: string; mime: string; size: number; path: string }>();
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: TOKEN,
      enqueue: {
        enqueue: ({ message }) => {
          enqueued.push(message);
          return { accepted: true, jobId: 'job_file', attemptId: 'attempt_file', runId: 9 };
        },
      },
      attachments: {
        saveAttachment: ({ name, mime, bytes }) => {
          const item = { id: 'attachment_exact', name, mime, size: bytes.length, path: 'C:\\safe\\attachment.txt' };
          stored.set(item.id, item);
          return item;
        },
        resolveAttachments: (ids) => ids.map((id) => {
          const item = stored.get(id);
          if (!item) throw new Error('unknown attachment');
          return item;
        }),
      },
      port: 0,
    });
    const headers = { 'x-workbench-token': TOKEN };
    const upload = await httpPost(b.port, '/api/attachments', {
      name: 'notes.txt', mime: 'text/plain', base64: Buffer.from('hello').toString('base64'),
    }, headers);
    expect(upload.status).toBe(201);
    expect(JSON.parse(upload.body)).toMatchObject({ id: 'attachment_exact', name: 'notes.txt', size: 5 });

    const admission = await httpPost(b.port, '/api/tasks', {
      message: 'Summarize this file', attachmentIds: ['attachment_exact'],
    }, headers);
    expect(admission.status).toBe(202);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toContain('Summarize this file');
    expect(enqueued[0]).toContain('notes.txt');
    expect(enqueued[0]).toContain('C:\\safe\\attachment.txt');

    const forged = await httpPost(b.port, '/api/tasks', {
      message: 'Read it', attachmentIds: ['C:\\Windows\\win.ini'],
    }, headers);
    expect(forged.status).toBe(400);
    expect(enqueued).toHaveLength(1);
    await b.close();
  });

  it('token-gates exact artifact metadata and content without accepting raw paths', async () => {
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: TOKEN,
      artifacts: {
        listArtifacts: ({ runId }) => runId === 7 ? [{
          id: 'art_exact', path: 'sun.svg', kind: 'file', tool: 'file_write', action: 'create',
          runId: 7, taskId: 'job_exact', sessionId: 'session_exact', createdAt: 1, bytes: 20, preview: 'sun',
        }] : [],
        readArtifact: (id) => id === 'art_exact'
          ? { id, name: 'sun.svg', mime: 'image/svg+xml', bytes: Buffer.from('<svg/>') }
          : null,
      },
      port: 0,
    });
    expect((await httpGet(b.port, '/api/artifacts?runId=7')).status).toBe(401);
    const headers = { 'x-workbench-token': TOKEN };
    const list = await httpGet(b.port, '/api/artifacts?runId=7', headers);
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body)).toMatchObject([{ id: 'art_exact', runId: 7 }]);
    const content = await httpGet(b.port, '/api/artifacts/art_exact/content', headers);
    expect(content.status).toBe(200);
    expect(content.contentType).toContain('image/svg+xml');
    expect(content.body).toBe('<svg/>');
    expect((await httpGet(b.port, '/api/artifacts/C%3A%5CWindows%5Cwin.ini/content', headers)).status).toBe(404);
    await b.close();
  });

  it('reports an approval authority conflict truthfully instead of calling valid JSON invalid', async () => {
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: TOKEN,
      approval: {
        decide: () => { throw new Error('Approval is no longer actionable'); },
      },
      port: 0,
    });
    const response = await httpPost(b.port, '/api/approvals/approval_stale/decision', {
      decision: 'approved',
    }, { 'x-workbench-token': TOKEN });

    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({ accepted: false, error: 'Approval is no longer actionable' });
    await b.close();
  });
});

describe('Workbench durable Job projections', () => {
  const PROJECTION_TOKEN = 'durable-projection-token';
  it('queries Job and Attempt identity and replays events from a Job sequence cursor', async () => {
    const jobs = {
      getJob: (id: string) => id === 'job_exact' ? { id, status: 'waiting', activeAttemptId: 'attempt_exact' } : null,
      getAttempt: (id: string) => id === 'attempt_exact' ? { id, jobId: 'job_exact', generation: 3 } : null,
      listEvents: (id: string, after: number) => id === 'job_exact'
        ? [{ jobId: id, jobSequence: after + 1, type: 'approval.created' }]
        : [],
    };
    const b = await startWorkbenchBridge({ reader: runStore, jobs, port: 0 });
    const job = await httpGet(b.port, '/api/jobs/job_exact');
    const attempt = await httpGet(b.port, '/api/attempts/attempt_exact');
    const events = await httpGet(b.port, '/api/jobs/job_exact/events?after=7');
    expect(JSON.parse(job.body)).toMatchObject({ id: 'job_exact', status: 'waiting' });
    expect(JSON.parse(attempt.body)).toMatchObject({ id: 'attempt_exact', generation: 3 });
    expect(JSON.parse(events.body)).toEqual([{ jobId: 'job_exact', jobSequence: 8, type: 'approval.created' }]);
    await b.close();
  });

  it('serves bounded authoritative Workbench runtime/provider/model bootstrap', async () => {
    const b = await startWorkbenchBridge({
      reader: runStore,
      port: 0,
      runtime: () => ({ provider: 'chatgpt-plus', model: 'gpt-5.5', local: true, connection: 'connected' }),
      execution: () => ({ available: true, runner: 'real', workerCount: 4, pending: 2, claimed: 1, inflight: 1, oldestPendingMs: 50, processed: 9 }),
      activeJobs: () => [{
        sessionId: 'session_exact', jobId: 'job_live', attemptId: 'attempt_live', runId: 17,
        title: 'Inspect package.json', status: 'approval_required', statusDetail: 'Approval required',
        updatedAt: 123, triggerEventId: 5, triggerStatus: 'claimed',
        queue: { pending: 2, claimed: 1, oldestPendingMs: 50 },
      }],
    });
    const { status, body } = await httpGet(b.port, '/api/workbench/bootstrap');
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      runtime: { version: expect.any(String), local: true },
      provider: { id: 'chatgpt-plus' },
      model: { id: 'gpt-5.5' },
      connection: 'connected',
      execution: { available: true, runner: 'real', workerCount: 4, pending: 0, claimed: 1, inflight: 0 },
      activeJobCount: 1,
      activeJobs: [{
        jobId: 'job_live', attemptId: 'attempt_live', runId: 17,
        title: 'Inspect package.json', status: 'approval_required', triggerEventId: 5,
      }],
      topology: {
        origin: 'same-origin',
        routes: {
          bootstrap: '/api/workbench/bootstrap',
          readiness: '/api/workbench/readiness',
          taskAdmission: '/api/tasks',
          runEvents: '/api/runs/{runId}/events',
          sessions: '/api/sessions',
          memory: null,
          voice: null,
          updates: null,
        },
      },
    });
    expect(body).not.toMatch(/apiKey|token|secret|password/i);
    await b.close();
  });

  it('derives running and queued counts from the same semantic active Job projection', async () => {
    const b = await startWorkbenchBridge({
      reader: runStore,
      port: 0,
      execution: () => ({ available: true, runner: 'real', workerCount: 4, pending: 9, claimed: 9, inflight: 9, oldestPendingMs: 50, processed: 9 }),
      activeJobs: () => [
        { sessionId: 's1', jobId: 'running', attemptId: 'a1', runId: 1, status: 'running', updatedAt: 1, triggerEventId: 1, triggerStatus: 'claimed' },
        { sessionId: 's2', jobId: 'queued', attemptId: 'a2', runId: 2, status: 'queued', updatedAt: 2, triggerEventId: 2, triggerStatus: 'pending' },
        { sessionId: 's3', jobId: 'approval', attemptId: 'a3', runId: 3, status: 'approval_required', updatedAt: 3, triggerEventId: 3, triggerStatus: 'claimed' },
        { sessionId: 's4', jobId: 'paused', attemptId: 'a4', runId: 4, status: 'paused', updatedAt: 4, triggerEventId: 4, triggerStatus: 'claimed' },
      ],
    });
    const { body } = await httpGet(b.port, '/api/workbench/bootstrap');
    expect(JSON.parse(body)).toMatchObject({
      activeJobCount: 4,
      execution: { inflight: 1, pending: 1, claimed: 3 },
    });
    await b.close();
  });

  it('does not claim a connected runtime when no runtime authority is wired', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, port: 0 });
    const { body } = await httpGet(b.port, '/api/workbench/bootstrap');
    expect(JSON.parse(body)).toMatchObject({
      connection: 'unavailable',
      execution: { available: false, runner: 'unavailable' },
      readOnly: true,
    });
    await b.close();
  });

  it('serves one canonical projection and current continuity checkpoint', async () => {
    const engine = createJobEngine({ db });
    const admitted = engine.submitJob({
      entryPoint: 'workbench', source: 'test', sessionId: 'session_projection',
      instanceId: 'inst-1', idempotencyNamespace: 'projection', idempotencyKey: 'exact',
      goal: 'project exact durable work',
    });
    engine.continuity!.capture({
      jobId: admitted.jobId, attemptId: admitted.attemptId, attemptGeneration: 1,
      reason: 'interrupted', idempotencyNamespace: 'test', idempotencyKey: 'checkpoint',
    });
    const b = await startWorkbenchBridge({
      reader: runStore, jobs: engine, continuity: engine.continuity,
      token: PROJECTION_TOKEN, workspacePath: process.cwd(), port: 0,
    });
    runStore.emitEventRich({
      runId: admitted.runId, category: 'assistant', kind: 'assistant.message', name: 'assistant_message',
      payload: { text: 'first ' }, visibility: 'user', source: 'test',
    });
    runStore.emitEventRich({
      runId: admitted.runId, category: 'assistant', kind: 'assistant.message', name: 'assistant_message',
      payload: { text: 'second' }, visibility: 'user', source: 'test',
    });
    const projection = await httpGet(
      b.port,
      `/api/jobs/${admitted.jobId}/projection?attemptId=${admitted.attemptId}&runId=${admitted.runId}`,
      { 'x-workbench-token': PROJECTION_TOKEN },
    );
    const checkpoint = await httpGet(b.port, `/api/jobs/${admitted.jobId}/continuity`);
    expect(projection.status).toBe(200);
    const projectedBody = JSON.parse(projection.body);
    expect(projectedBody).toMatchObject({
      identity: { jobId: admitted.jobId, attemptId: admitted.attemptId, runId: admitted.runId },
      receipt: { terminal: false, status: 'queued' },
      assistantOutput: [
        { text: 'first ' },
        { text: 'second' },
      ],
    });
    expect(projectedBody.assistantOutput[0].sequence).toBeLessThan(projectedBody.assistantOutput[1].sequence);
    expect(JSON.parse(checkpoint.body)).toMatchObject({
      jobId: admitted.jobId, attemptId: admitted.attemptId, reason: 'interrupted', validity: 'current',
    });
    await b.close();
  });

  it('recovers only surviving user-visible deltas from a completed attempt with no final reply event', async () => {
    const engine = createJobEngine({ db });
    const admitted = engine.submitJob({
      entryPoint: 'workbench', source: 'test', sessionId: 'session_stream_recovery',
      instanceId: 'inst-1', idempotencyNamespace: 'projection', idempotencyKey: 'stream-recovery',
      goal: 'reopen a streamed reply',
    });
    const bridge = await startWorkbenchBridge({ reader: runStore, jobs: engine, token: PROJECTION_TOKEN, port: 0 });
    const route = `/api/jobs/${admitted.jobId}/projection?attemptId=${admitted.attemptId}&runId=${admitted.runId}`;
    const project = async () => JSON.parse((await httpGet(bridge.port, route, { 'x-workbench-token': PROJECTION_TOKEN })).body);
    const emit = (kind: string, text: string, visibility: 'user' | 'model' = 'user') =>
      runStore.emitEventRich({
        runId: admitted.runId, category: 'assistant', kind, name: kind.replace('.', '_'),
        payload: { text }, visibility, source: 'test',
      });
    try {
      emit('assistant.stream', 'discarded ');
      emit('assistant.reset', '');
      emit('assistant.stream', 'internal ', 'model');
      emit('assistant.stream', 'first ');
      emit('assistant.stream', 'second');
      expect((await project()).assistantOutput).toEqual([]);

      const lease = engine.claimAttempt({ attemptId: admitted.attemptId, ownerId: 'test', ttlMs: 30_000 });
      if (!lease.acquired || !lease.fenceToken || lease.generation === undefined) throw new Error('claim failed');
      const identity = { attemptId: admitted.attemptId, generation: lease.generation, fenceToken: lease.fenceToken };
      engine.transitionAttempt({ ...identity, expectedStateVersion: 1, to: 'running', eventIdempotencyKey: 'stream-attempt-start', producer: 'test' });
      engine.transitionJob({ ...identity, jobId: admitted.jobId, expectedStateVersion: 0, to: 'running', eventIdempotencyKey: 'stream-job-start', producer: 'test' });
      engine.transitionAttempt({ ...identity, expectedStateVersion: 2, to: 'succeeded', eventIdempotencyKey: 'stream-attempt-done', producer: 'test' });
      engine.finalizeJob({ ...identity, jobId: admitted.jobId, expectedStateVersion: 1, status: 'completed',
        outcome: 'completed', finishReason: 'stop', eventIdempotencyKey: 'stream-job-done', producer: 'test' });

      expect((await project()).assistantOutput.map((entry: { text: string }) => entry.text)).toEqual(['first ', 'second']);
      emit('assistant.message', 'authoritative');
      expect((await project()).assistantOutput.map((entry: { text: string }) => entry.text)).toEqual(['authoritative']);
    } finally {
      await bridge.close();
    }
  });

  it('authorizes durable projections and hides Jobs bound to another workspace', async () => {
    const jobs = {
      getJob: (id: string) => id === 'job_other'
        ? { id, status: 'completed', activeAttemptId: null, workspaceId: path.resolve('other-workspace') }
        : null,
    } as never;
    const b = await startWorkbenchBridge({
      reader: runStore,
      jobs,
      token: PROJECTION_TOKEN,
      workspacePath: process.cwd(),
      port: 0,
    });

    expect((await httpGet(b.port, '/api/jobs/job_other/projection')).status).toBe(401);
    expect((await httpGet(
      b.port,
      '/api/jobs/job_other/projection',
      { 'x-workbench-token': PROJECTION_TOKEN },
    )).status).toBe(404);
    await b.close();
  });

  it('gates Continue and preserves the exact durable decision', async () => {
    const calls: string[] = [];
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: 'continue-token',
      continuity: {
        get: (checkpointId) => checkpointId === 'checkpoint_exact' ? { checkpointId, jobId: 'job_exact' } : null,
        getLatest: () => null,
        listForWorkspace: () => [],
      },
      continueTask: {
        async continue(checkpointId, idempotencyKey) {
          calls.push(`${checkpointId}:${idempotencyKey}`);
          await Promise.resolve();
          return { decision: 'blocked_unknown_effect', checkpointId, reason: 'Unknown effects require reconciliation' };
        },
      },
      port: 0,
    });
    expect((await httpPost(b.port, '/api/checkpoints/checkpoint_exact/continue', {
      jobId: 'job_exact', idempotencyKey: 'continue-key',
    })).status).toBe(401);
    const result = await httpPost(b.port, '/api/checkpoints/checkpoint_exact/continue', {
      jobId: 'job_exact', idempotencyKey: 'continue-key',
    }, { 'x-workbench-token': 'continue-token' });
    expect(result.status).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({
      accepted: false, decision: 'blocked_unknown_effect', reason: 'Unknown effects require reconciliation',
    });
    expect(calls).toEqual(['checkpoint_exact:continue-key']);
    const foreign = await httpPost(b.port, '/api/checkpoints/checkpoint_exact/continue', {
      jobId: 'job_foreign', idempotencyKey: 'foreign-key',
    }, { 'x-workbench-token': 'continue-token' });
    expect(foreign.status).toBe(409);
    expect(calls).toEqual(['checkpoint_exact:continue-key']);
    await b.close();
  });

  it('projects exact browser state and gates user-control transitions', async () => {
    const actions: string[] = [];
    const browser = {
      browserSessionId: 'browser_exact', jobId: 'job_exact', attemptId: 'attempt_exact',
      generation: 3, state: 'ready', mode: 'owned',
    };
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: 'browser-token',
      browser: {
        get: (jobId) => jobId === 'job_exact' ? browser : null,
        take: (jobId) => { actions.push(`take:${jobId}`); return { ...browser, state: 'user_control' }; },
        return: (jobId) => { actions.push(`return:${jobId}`); return browser; },
        clear: (jobId) => { actions.push(`clear:${jobId}`); return { ...browser, state: 'lost' }; },
      },
      port: 0,
    });

    const projected = await httpGet(b.port, '/api/jobs/job_exact/browser');
    expect(projected.status).toBe(200);
    expect(JSON.parse(projected.body)).toEqual({ browser });

    expect((await httpPost(b.port, '/api/jobs/job_exact/browser/take', {})).status).toBe(401);
    const taken = await httpPost(
      b.port,
      '/api/jobs/job_exact/browser/take',
      {},
      { 'x-workbench-token': 'browser-token' },
    );
    expect(taken.status).toBe(202);
    expect(JSON.parse(taken.body)).toMatchObject({
      accepted: true,
      browser: { browserSessionId: 'browser_exact', state: 'user_control' },
    });
    expect(actions).toEqual(['take:job_exact']);
    await b.close();
  });

  it('projects coding sessions and gates exact promotion decisions', async () => {
    const decisions: string[] = [];
    const session = {
      codingSessionId: 'coding_exact', childJobId: 'child_exact', childAttemptId: 'attempt_exact',
      generation: 2, state: 'ready_for_review', changedPaths: ['src/result.ts'],
      promotion: { promotionId: 'promotion_exact', state: 'prepared' },
    } as any;
    const b = await startWorkbenchBridge({
      reader: runStore,
      token: 'coding-token',
      coding: {
        list: (jobId) => jobId === 'parent_exact' ? [session] : [],
        review: async (promotionId) => ({
          promotionId,
          codingSessionId: 'coding_exact',
          state: 'prepared',
          files: [{
            path: 'src/result.ts', operation: 'update', before: 'old', after: 'new',
            beforeHash: 'before', afterHash: 'after', truncated: false,
          }],
          truncated: false,
        }),
        apply: async (promotionId) => { decisions.push(`apply:${promotionId}`); return { disposition: 'applied' }; },
        discard: async (promotionId) => { decisions.push(`discard:${promotionId}`); return { disposition: 'rejected' }; },
        discardUnknown: async (codingSessionId) => {
          decisions.push(`discard-unknown:${codingSessionId}`);
          return { codingSessionId, state: 'failed', reconciliationState: 'reconciled', workspaceState: 'released' };
        },
      },
      port: 0,
    });

    const projected = await httpGet(b.port, '/api/jobs/parent_exact/coding');
    expect(projected.status).toBe(200);
    expect(JSON.parse(projected.body)).toMatchObject({
      sessions: [{ codingSessionId: 'coding_exact', state: 'ready_for_review', changedPaths: ['src/result.ts'] }],
    });
    expect((await httpGet(b.port, '/api/coding/promotions/promotion_exact/review')).status).toBe(401);
    const review = await httpGet(
      b.port,
      '/api/coding/promotions/promotion_exact/review',
      { 'x-workbench-token': 'coding-token' },
    );
    expect(review.status).toBe(200);
    expect(JSON.parse(review.body)).toMatchObject({
      promotionId: 'promotion_exact',
      files: [{ path: 'src/result.ts', before: 'old', after: 'new' }],
    });
    expect((await httpPost(b.port, '/api/coding/promotions/promotion_exact/apply', { confirmed: true })).status).toBe(401);
    expect((await httpPost(
      b.port,
      '/api/coding/promotions/promotion_exact/apply',
      { confirmed: false },
      { 'x-workbench-token': 'coding-token' },
    )).status).toBe(400);
    const applied = await httpPost(
      b.port,
      '/api/coding/promotions/promotion_exact/apply',
      { confirmed: true },
      { 'x-workbench-token': 'coding-token' },
    );
    expect(applied.status).toBe(202);
    expect(JSON.parse(applied.body)).toMatchObject({ accepted: true, result: { disposition: 'applied' } });
    const discarded = await httpPost(
      b.port,
      '/api/coding/promotions/promotion_exact/discard',
      { confirmed: true },
      { 'x-workbench-token': 'coding-token' },
    );
    expect(discarded.status).toBe(202);
    expect((await httpPost(
      b.port,
      '/api/coding/sessions/coding_exact/discard',
      { confirmed: true },
    )).status).toBe(401);
    expect((await httpPost(
      b.port,
      '/api/coding/sessions/coding_exact/discard',
      { confirmed: false },
      { 'x-workbench-token': 'coding-token' },
    )).status).toBe(400);
    const unknownDiscarded = await httpPost(
      b.port,
      '/api/coding/sessions/coding_exact/discard',
      { confirmed: true },
      { 'x-workbench-token': 'coding-token' },
    );
    expect(unknownDiscarded.status).toBe(202);
    expect(JSON.parse(unknownDiscarded.body)).toMatchObject({
      accepted: true,
      result: { codingSessionId: 'coding_exact', reconciliationState: 'reconciled', workspaceState: 'released' },
    });
    expect(decisions).toEqual(['apply:promotion_exact', 'discard:promotion_exact', 'discard-unknown:coding_exact']);
    await b.close();
  });
});

describe('Workbench Automation lifecycle bridge', () => {
  it('routes authorized removal through the existing durable Automation authority', async () => {
    const remove = vi.fn(() => ({
      automationId: 'automation_exact',
      removedAt: 123,
      removedBy: 'workbench',
    }));
    const bridge = await startWorkbenchBridge({
      reader: runStore,
      token: 'automation-lifecycle-token',
      automations: { remove } as any,
      port: 0,
    });
    try {
      expect((await httpPost(
        bridge.port,
        '/api/automations/automation_exact/remove',
        {},
      )).status).toBe(401);
      const response = await httpPost(
        bridge.port,
        '/api/automations/automation_exact/remove',
        {},
        { 'x-workbench-token': 'automation-lifecycle-token' },
      );
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        automationId: 'automation_exact',
        removedAt: 123,
        removedBy: 'workbench',
      });
      expect(remove).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith('automation_exact', 'workbench');
    } finally {
      await bridge.close();
    }
  });
});

// ── Serving the built React dashboard (dashboard-next/out) ────────────────────

describe('Workbench bridge — static React dashboard', () => {
  const TOKEN = 'static-token-xyz';
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-static-'));
    fs.writeFileSync(path.join(dir, 'index.html'),
      '<!doctype html><html><head><title>React</title></head><body>Aiden React Dashboard</body></html>');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("aiden")');
  });
  afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ } });

  it('★ serves the built index.html at / with the write token injected', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, token: TOKEN, staticDir: dir, port: 0 });
    const { status, contentType, cacheControl, body } = await httpGet(b.port, '/');
    expect(status).toBe(200);
    expect(contentType).toMatch(/text\/html/);
    expect(cacheControl).toBe('no-store');
    expect(body).toContain('Aiden React Dashboard');
    expect(body).toContain('window.__WB_TOKEN__="' + TOKEN + '"');   // only the served page holds the token
    await b.close();
  });

  it('serves static assets with the right content-type', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, token: TOKEN, staticDir: dir, port: 0 });
    const { status, contentType, body } = await httpGet(b.port, '/app.js');
    expect(status).toBe(200);
    expect(contentType).toMatch(/javascript/);
    expect(body).toContain('console.log');
    await b.close();
  });

  it('★ falls back to index.html for client-side routes (SPA)', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, token: TOKEN, staticDir: dir, port: 0 });
    const { status, body } = await httpGet(b.port, '/some/client/route');
    expect(status).toBe(200);
    expect(body).toContain('Aiden React Dashboard');
    await b.close();
  });

  it('refuses encoded path traversal out of the static dir (403)', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, token: TOKEN, staticDir: dir, port: 0 });
    const { status } = await httpGet(b.port, '/..%2f..%2fpackage.json');
    expect(status).toBe(403);
    await b.close();
  });

  it('keeps the built-in page reachable at /plain', async () => {
    const b = await startWorkbenchBridge({ reader: runStore, token: TOKEN, staticDir: dir, port: 0 });
    const { status, body } = await httpGet(b.port, '/plain');
    expect(status).toBe(200);
    expect(body).toContain('class="sidebar"');             // the built-in page, not React
    expect(body).not.toContain('Aiden React Dashboard');
    await b.close();
  });

  it('without a staticDir, / still serves the built-in page (unchanged)', async () => {
    const { status, body } = await httpGet(bridge.port, '/');   // beforeEach bridge has no staticDir
    expect(status).toBe(200);
    expect(body).toContain('class="sidebar"');
    expect(body).not.toContain('Aiden React Dashboard');
  });
});
