import type { RunStatus, TaskStatus } from '@buildflow/shared';
import { STATUS_LABEL } from '../lib/format';

export function StatusBadge({ status, size = 'md' }: { status: RunStatus | TaskStatus; size?: 'sm' | 'md' }) {
  return (
    <span className={`badge badge-${size} status-${status.toLowerCase()}`}>
      <span className="badge-dot" aria-hidden />
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}
