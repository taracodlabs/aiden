import type { PendingTaskDraft, TaskContinuation } from '../../core/v4/workbench/continuationStore';
import type { WorkbenchAttachment } from './aidenClient';
export type { PendingTaskDraft, TaskContinuation };
export interface ContinuationSnapshot {
  record: TaskContinuation | null;
  attachments: WorkbenchAttachment[];
  attachmentError: boolean;
  onboardingComplete?: boolean;
}
export { loadTaskContinuation, saveTaskContinuation } from './aidenClient';
export const newTaskDraft = (): PendingTaskDraft => ({ text: '', attachmentIds: [], mode: 'auto', step: 0, fullSetupStep: 0, flow: 'guided', onboardingComplete: false });
