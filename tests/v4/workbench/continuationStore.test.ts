import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkbenchContinuationStore, emptyTaskDraft } from '../../../core/v4/workbench/continuationStore';

describe('durable passive task continuation', () => {
  it('reopens safe progress and pending files after the database closes; isolates workspaces and stale writers', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiden-continuation-'));
    const file = path.join(dir, 'daemon.db');
    let db = new Database(file);
    try {
      let store = new WorkbenchContinuationStore(db, '/owned/one');
      const record = store.save('session-one', 0, { ...emptyTaskDraft(), text: 'Explain this selected project', attachmentIds: ['owned-file'], step: 2 });
      db.close(); db = new Database(file); store = new WorkbenchContinuationStore(db, '/owned/one');
      expect(store.read()).toEqual(record);
      expect(new WorkbenchContinuationStore(db, '/owned/two').read()).toBeNull();
      expect(() => store.save('session-one', 0, emptyTaskDraft())).toThrow(/another window/);
      expect(store.read('different-session')).toBeNull();
      expect(store.read()?.text).toBe('Explain this selected project');
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('consumes a draft atomically with normal admission, never replays it on read or duplicate submit', () => {
    const db = new Database(':memory:');
    try {
      const store = new WorkbenchContinuationStore(db, '/owned');
      db.exec('CREATE TABLE jobs (id TEXT)');
      const record = store.save('session', 0, { ...emptyTaskDraft(), text: 'A normal task' });
      const input = { sessionId: record.sessionId, requestKey: record.requestKey, text: record.text, attachmentIds: [], mode: 'chat' as const };
      const enqueue = () => { db.prepare('INSERT INTO jobs VALUES (?)').run('job'); return { jobId: 'job', attemptId: 'attempt', runId: 1 }; };
      expect(() => store.admit(input, () => { enqueue(); throw Error('admission failed'); })).toThrow();
      expect(db.prepare('SELECT * FROM jobs').all()).toHaveLength(0);
      expect(store.read()?.text).toBe('A normal task');
      store.admit(input, enqueue);
      expect(store.read()).toMatchObject({ text: '', admission: { jobId: 'job' } });
      expect(() => store.admit(input, enqueue)).toThrow(/already submitted/);
      expect(db.prepare('SELECT * FROM jobs').all()).toHaveLength(1);
      expect(() => store.save('session', record.revision, { ...emptyTaskDraft(), text: 'stale draft' })).toThrow();
    } finally { db.close(); }
  });
});
