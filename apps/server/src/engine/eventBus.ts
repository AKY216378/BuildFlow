import type { RunEvent } from '@buildflow/shared';

export type EventListener = (event: RunEvent) => void;

/**
 * In-process pub/sub for live updates. Events are persisted (events table) *before* they are
 * published, so a subscriber that reconnects can replay anything it missed by event id.
 */
export class EventBus {
  private readonly byRun = new Map<string, Set<EventListener>>();
  private readonly global = new Set<EventListener>();

  subscribe(runId: string, listener: EventListener): () => void {
    if (!this.byRun.has(runId)) this.byRun.set(runId, new Set());
    this.byRun.get(runId)!.add(listener);
    return () => {
      const set = this.byRun.get(runId);
      set?.delete(listener);
      if (set && set.size === 0) this.byRun.delete(runId);
    };
  }

  subscribeAll(listener: EventListener): () => void {
    this.global.add(listener);
    return () => this.global.delete(listener);
  }

  publish(event: RunEvent): void {
    const deliver = (listener: EventListener) => {
      try {
        listener(event);
      } catch {
        // A faulty subscriber (e.g. a closed socket) must never break the engine.
      }
    };
    this.byRun.get(event.runId)?.forEach(deliver);
    this.global.forEach(deliver);
  }
}
