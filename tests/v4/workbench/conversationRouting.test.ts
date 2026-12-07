import { expect, it } from 'vitest';
import { routeConversationRequest, readConversationMode, saveConversationMode } from '../../../dashboard-next/lib/conversationRouting';

it('routes an explicit Visual Studio or .NET build request through normal Work without granting access', () => {
  expect(routeConversationRequest('auto', 'Build and run this Visual Studio project')).toBe('work');
  expect(routeConversationRequest('auto', 'Build Owned.csproj')).toBe('work');
  expect(routeConversationRequest('chat', 'Build Owned.csproj')).toBe('chat');
  expect(routeConversationRequest('auto', 'Build a business plan')).toBe('chat');
});

it('retains explicit Chat-only on refresh without applying it to another conversation', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  saveConversationMode(storage, 'chat-one', 'chat');
  expect(readConversationMode(storage, 'chat-one')).toBe('chat');
  expect(readConversationMode(storage, 'chat-two')).toBe('auto');
  expect(readConversationMode({ getItem: () => 'corrupted' }, 'chat-one')).toBe('chat');
});

it('keeps ordinary and ambiguous requests in Chat and respects explicit Chat-only', () => {
  for (const text of ['Explain this error', 'What did you change?', 'Fix it', 'Run something', 'Write a poem', 'Create a plan', 'Could this be better?', '"delete everything"', 'Do not change files', 'Fix parser.ts but only explain', 'If I run tests, what happens?']) {
    expect(routeConversationRequest('auto', text)).toBe('chat');
  }
  expect(routeConversationRequest('chat', 'Fix parser.ts')).toBe('chat');
  expect(routeConversationRequest('work', 'Inspect the repository')).toBe('work');
});

it('routes deliberate actions without a classifier call or granting any permission', () => {
  for (const text of ['Run the tests', 'Please fix parser.ts', 'Connect my Gmail', 'Read README.md']) {
    expect(routeConversationRequest('auto', text)).toBe('work');
  }
  expect(routeConversationRequest('auto', 'Fix it.', 'Explain the TypeError: value is not callable in parser.ts')).toBe('work');
  expect(routeConversationRequest('auto', 'Fix it.', 'Explain this problem')).toBe('chat');
});

it('resolves a follow-up action against an explicitly named text file', () => {
  expect(routeConversationRequest('auto', 'Fix it.', 'Explain this error in greeting.txt: helo should be hello.')).toBe('work');
  expect(routeConversationRequest('chat', 'Fix it.', 'Explain this error in greeting.txt: helo should be hello.')).toBe('chat');
});
