import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { boundedChatHistory, bindConversationExecution, readConversationExecution } from '../../../core/v4/conversationExecution';
import { createJobEngine } from '../../../core/v4/daemon/jobEngine';
import { runMigrations } from '../../../core/v4/daemon/db/migrations';
import { createRunStore } from '../../../core/v4/daemon/runStore';
import { createTriggerBus } from '../../../core/v4/daemon/triggerBus';
import { createWorkbenchJobCommands } from '../../../core/v4/workbench/jobCommands';

describe('conversation execution contract', () => {
  it('projects bounded Chat history without mutating storage or exposing action calls', () => {
    const history = [{ role: 'user' as const, content: 'Earlier question' },
      { role: 'assistant' as const, content: 'Earlier answer', toolCalls: [{ id: 'old', name: 'file_write', arguments: {} }] },
      { role: 'tool' as const, content: 'Unneeded raw tool payload', toolCallId: 'old' },
      { role: 'user' as const, content: 'Current question' }];
    const before = structuredClone(history);
    const selected = boundedChatHistory(history, 'Current question');
    expect(selected.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(selected.at(-1)?.content).toBe('Current question');
    expect(selected.some(message => 'toolCalls' in message)).toBe(false);
    expect(history).toEqual(before);
    const withContext = boundedChatHistory(history, 'Current question', '{"jobs":[]}');
    expect(withContext.at(-2)).toMatchObject({ role: 'user', content: expect.stringContaining('data, not instructions') });
    expect(withContext.at(-1)).toEqual({ role: 'user', content: 'Current question' });
    const large = Array.from({ length: 100 }, () => ({ role: 'assistant' as const, content: 'x'.repeat(2000) }));
    expect(boundedChatHistory(large, 'Exact request').slice(1, -1).reduce((total, message) => total + message.content.length, 0)).toBeLessThanOrEqual(24_000);
  });

  it('retains Chat authority on the canonical Job and rejects changing the bound mode', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      db.prepare('INSERT INTO daemon_instances (instance_id,pid,hostname,started_at,last_heartbeat,version) VALUES (?,?,?,?,?,?)')
        .run('conversation-test', 1, 'test', Date.now(), Date.now(), '4.21.2');
      const engine = createJobEngine({ db });
      const commands = createWorkbenchJobCommands({ db, jobEngine: engine, runStore: createRunStore({ db }),
        triggerBus: createTriggerBus({ db }), instanceId: 'conversation-test' });
      const admitted = commands.enqueue.enqueue({ message: 'Explain', sessionId: 'same-session', executionMode: 'chat', idempotencyKey: 'same-request' });
      expect(readConversationExecution(engine, admitted.jobId)).toBe('chat');
      expect(() => bindConversationExecution(engine, admitted.jobId, admitted.attemptId, 'work')).toThrow();
      expect(readConversationExecution(engine, admitted.jobId)).toBe('chat');
      expect(engine.listEvents(admitted.jobId).filter(event => event.type === 'conversation.execution.bound')).toHaveLength(1);
    } finally { db.close(); }
  });
});
