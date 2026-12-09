import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunDetailDTO, RunEvent } from '@buildflow/shared';
import { api, ApiError } from './client';

export type StreamState = 'connecting' | 'live' | 'reconnecting';

/**
 * Live run state: the detail snapshot is fetched over REST and refreshed (debounced) whenever
 * the SSE stream delivers an event. EventSource reconnects on its own and sends
 * Last-Event-ID, so the server replays anything missed while disconnected.
 */
export function useRun(runId: string) {
  const [detail, setDetail] = useState<RunDetailDTO | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [stream, setStream] = useState<StreamState>('connecting');
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    try {
      setDetail(await api.getRun(runId));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, [runId]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void refresh();
    }, 120);
  }, [refresh]);

  useEffect(() => {
    setDetail(null);
    setEvents([]);
    void refresh();
    const source = new EventSource(api.eventsUrl(runId));
    source.onopen = () => setStream('live');
    source.onerror = () => setStream('reconnecting');
    source.onmessage = (message) => {
      const event = JSON.parse(message.data as string) as RunEvent;
      setEvents((prev) => (prev.length > 0 && prev[prev.length - 1]!.id >= event.id ? prev : [...prev, event]));
      scheduleRefresh();
    };
    return () => {
      source.close();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    };
  }, [runId, refresh, scheduleRefresh]);

  return { detail, setDetail, events, error, stream, refresh };
}

/** Re-renders every `intervalMs` while `active` (for countdowns and elapsed timers). */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return now;
}
