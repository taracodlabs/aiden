'use client';
import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { loadTaskContinuation, saveTaskContinuation, newTaskDraft, type TaskContinuation, type PendingTaskDraft } from './taskContinuation';
import type { WorkbenchAttachment } from './aidenClient';

/** Only passive progress is restored. Execution, approvals and account flows require explicit actions. */
export function useTaskContinuation(conversationId: string) {
  const generation = useRef(0);
  const model = useRef({ sessionId: '', record: null as TaskContinuation | null, draft: newTaskDraft(),
    attachments: [] as WorkbenchAttachment[], missingAttachments: [] as string[], ready: false, pending: false, saving: 0, error: null as string | null });
  const [view, setView] = useState({ ...model.current });
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const publish = useCallback(() => setView({ ...model.current }), []);

  const reconcile = useCallback(async () => {
    const request = generation.current;
    const snapshot = await loadTaskContinuation(model.current.sessionId || conversationId || undefined);
    if (request !== generation.current) return;
    const sessionId = snapshot.record?.sessionId || conversationId || model.current.sessionId || `session_${crypto.randomUUID()}`;
    const missingAttachments = snapshot.attachmentError ? snapshot.record?.attachmentIds ?? [] : [];
    model.current = { sessionId, record: snapshot.record, draft: snapshot.record ?? { ...newTaskDraft(), onboardingComplete: snapshot.onboardingComplete ?? false },
      attachments: snapshot.attachmentError ? missingAttachments.map(id => ({ id, name: 'Unavailable selected file — remove and reselect', mime: 'application/octet-stream', size: 0 })) : snapshot.attachments,
      missingAttachments, ready: true, pending: false, saving: 0,
      error: snapshot.attachmentError ? 'A selected file is unavailable. Remove it or select it again before sending.' : null };
    publish();
  }, [conversationId, publish]);
  useEffect(() => {
    generation.current += 1;
    const request = generation.current;
    model.current = { sessionId: conversationId, record: null, draft: newTaskDraft(), attachments: [], missingAttachments: [],
      ready: false, pending: false, saving: 0, error: null };
    queue.current = Promise.resolve();
    publish();
    void reconcile().catch(() => {
      if (request !== generation.current) return;
      model.current.error = 'Saved progress could not be loaded. Reconnect and reload before editing.';
      publish();
    });
    return () => { generation.current += 1; };
  }, [conversationId, reconcile, publish]);

  const persist = useCallback((draft: PendingTaskDraft) => {
    const owner = model.current;
    const sessionId = owner.sessionId;
    owner.saving += 1;
    publish();
    const work = queue.current.then(async () => {
      if (owner.error) throw new Error(owner.error);
      owner.record = await saveTaskContinuation(sessionId, owner.record?.revision ?? 0, draft);
    });
    queue.current = work.catch(() => {
      owner.error = 'Edits are not confirmed saved. Keep this window open, copy your request if needed, then reload to reconcile.';
    }).finally(() => {
      owner.saving -= 1;
      if (owner === model.current) publish();
    });
    return queue.current;
  }, [publish]);
  const update = useCallback((patch: Partial<PendingTaskDraft>) => {
    if (!model.current.ready || model.current.pending) return;
    model.current.draft = { ...model.current.draft, ...patch };
    void persist(model.current.draft);
  }, [persist]);
  const setInput = useCallback((next: SetStateAction<string>) => update({ text: typeof next === 'function' ? next(model.current.draft.text) : next }), [update]);
  const setMode = useCallback((next: SetStateAction<'auto' | 'chat' | 'work'>) => update({ mode: typeof next === 'function' ? next(model.current.draft.mode) : next }), [update]);
  const setAttachments = useCallback((next: SetStateAction<WorkbenchAttachment[]>) => {
    if (!model.current.ready || model.current.pending) return;
    const attachments = typeof next === 'function' ? next(model.current.attachments) : next;
    model.current.attachments = attachments;
    if (model.current.missingAttachments.length) {
      model.current.missingAttachments = model.current.missingAttachments.filter(id => attachments.some(a => a.id === id));
      if (model.current.missingAttachments.length) { publish(); return; }
      model.current.error = null;
    }
    update({ attachmentIds: attachments.map(a => a.id) });
  }, [update, publish]);
  const prepare = useCallback(async (text: string) => {
    if (!model.current.ready || model.current.pending || model.current.error) throw new Error('Pending task recovery is not ready. Reconnect and reload.');
    model.current.pending = true;
    const owner = model.current;
    model.current.draft = { ...model.current.draft, text };
    await persist(model.current.draft);
    if (owner !== model.current) throw new Error('The selected conversation changed. No task was sent.');
    if (model.current.error || !model.current.record) { model.current.pending = false; publish(); throw new Error('Your request was not confirmed saved. No task was sent.'); }
    return model.current.record;
  }, [persist, publish]);
  return { ...view, input: view.draft.text, mode: view.draft.mode, setInput, setMode, setAttachments, update, prepare, reconcile };
}
