'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { loadSystemReadiness, type SystemReadinessProjection } from './aidenClient';

/** UI-only request ordering: discarded observations cannot restore an old badge. */
export function useReadinessSnapshot(sessionId?: string) {
  const sequence = useRef(0);
  const [observation, setObservation] = useState<{
    scope: string | undefined;
    snapshot: SystemReadinessProjection | null;
    error: string | null;
    checking: boolean;
  }>({ scope: sessionId, snapshot: null, error: null, checking: true });

  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    setObservation({ scope: sessionId, snapshot: null, error: null, checking: true });
    try {
      const snapshot = await loadSystemReadiness(sessionId);
      if (sequence.current === request) setObservation({ scope: sessionId, snapshot, error: null, checking: false });
    } catch {
      if (sequence.current === request) setObservation({ scope: sessionId, snapshot: null,
        error: 'Readiness could not be checked. Reconnect and try again.', checking: false });
    }
  }, [sessionId]);

  useEffect(() => {
    void refresh();
    const invalidate = () => { void refresh(); };
    window.addEventListener('aiden:readiness-invalidated', invalidate);
    window.addEventListener('focus', invalidate);
    // External configuration changes are observed again; observations are never indefinite.
    const timer = window.setInterval(invalidate, 30_000);
    return () => {
      sequence.current += 1;
      window.removeEventListener('aiden:readiness-invalidated', invalidate);
      window.removeEventListener('focus', invalidate);
      window.clearInterval(timer);
    };
  }, [refresh]);

  // A new scope must not render the old scope's result before its effect runs.
  const current = observation.scope === sessionId
    ? observation : { snapshot: null, error: null, checking: true };
  return { ...current, refresh };
}
