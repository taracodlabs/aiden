import type { SystemReadinessItem } from './aidenClient';
import type { StatusTone } from '../components/ProductUI';

/** Explain observed backend facts. This projection never authorizes an action. */
export function presentReadinessItem(item: SystemReadinessItem): { label: string; tone: StatusTone } {
  if (item.state === 'checking') return { label: 'Checking', tone: 'running' };
  if (item.checkedAt <= 0) return { label: 'Not checked', tone: 'unknown' };
  if (item.supported === false) return { label: 'Unavailable', tone: 'disabled' };
  if (item.availableActions?.includes('review_browser_permission')) return { label: 'Needs permission', tone: 'attention' };
  if (!item.configured && ['setup_available', 'needs_setup'].includes(item.state)) {
    return { label: 'Not configured', tone: 'disabled' };
  }
  if (item.runtimeAvailable === false) return { label: 'Needs prerequisite', tone: 'attention' };
  if (item.permissionAvailable === false) return { label: 'Needs permission', tone: 'attention' };
  if (item.authenticated === false) return { label: 'Needs sign-in', tone: 'attention' };
  if (item.state === 'unavailable') return { label: 'Unavailable', tone: 'disabled' };
  if (item.state === 'degraded') return { label: 'Degraded', tone: 'degraded' };
  if (item.ready === true && item.state === 'ready') return { label: 'Ready', tone: 'ready' };
  return { label: 'Needs attention', tone: item.severity === 'error' ? 'failed' : 'attention' };
}
