import type { RunEvent } from '@buildflow/shared';
import { describeEvent, formatTime } from '../lib/format';

/** Newest-first activity log built from the persisted event stream. */
export function Timeline({ events, onSelectTask }: { events: RunEvent[]; onSelectTask?: (key: string) => void }) {
  if (events.length === 0) return <p className="muted">No events yet.</p>;
  return (
    <ol className="timeline">
      {[...events].reverse().map((event) => {
        const { text, tone } = describeEvent(event);
        const key = (event.payload.key ?? event.payload.taskKey) as string | undefined;
        return (
          <li key={event.id} className={`tl tl-${tone}`}>
            <time>{formatTime(event.createdAt)}</time>
            <span className="tl-dot" aria-hidden />
            {key && onSelectTask ? (
              <button type="button" className="tl-text link" onClick={() => onSelectTask(key)}>
                {text}
              </button>
            ) : (
              <span className="tl-text">{text}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
