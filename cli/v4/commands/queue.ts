/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * cli/v4/commands/queue.ts — v4.12.1 Pillar 4 Slice 2a.
 *
 * `/queue` — list the type-next queue (messages typed while a turn was
 * running, waiting to run). `/queue clear` — empty it. So a queued message is
 * never invisible or un-cancellable.
 */
import type { SlashCommand } from '../commandRegistry';

/** Build a display-only preview without changing the queued submission. */
export function formatQueuePreview(message: string, maxLength = 100): string {
  const singleLine = message.replace(/\s+/gu, ' ').trim();
  return singleLine.length > maxLength
    ? `${singleLine.slice(0, Math.max(0, maxLength - 1))}…`
    : singleLine;
}

export const queue: SlashCommand = {
  name: 'queue',
  description: 'List the type-next queue (or `/queue clear` to empty it).',
  category: 'system',
  icon: '📝',
  handler: async (ctx) => {
    const session = ctx.session;
    if (!session?.listQueue || !session.clearQueue) {
      ctx.display.warn('Not available in this context.');
      return {};
    }
    const sub = (ctx.args[0] ?? '').trim().toLowerCase();
    if (sub === 'clear') {
      const n = session.clearQueue();
      ctx.display.success(n > 0 ? `Cleared ${n} queued message${n === 1 ? '' : 's'}.` : 'Queue was already empty.');
      return {};
    }
    const items = session.listQueueEntries?.()
      ?? session.listQueue().map((message) => ({ inputId: null, message }));
    if (items.length === 0) {
      ctx.display.info('Type-next queue is empty. Type while a turn runs to queue a message (see /busy).');
      return {};
    }
    ctx.display.info(`Type-next queue (${items.length}) — runs in order after the current turn:`);
    items.forEach((entry, i) => {
      const identity = entry.inputId ? `[${entry.inputId}] ` : '';
      ctx.display.write(`  ${i + 1}. ${identity}${formatQueuePreview(entry.message)}\n`);
    });
    ctx.display.dim('Run /queue clear to empty it.');
    return {};
  },
};
