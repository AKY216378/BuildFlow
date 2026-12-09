import { useEffect, useState } from 'react';
import { AGENT_LABELS, type AttemptDTO, type RunDetailDTO, type RunDTO, type TaskDTO } from '@buildflow/shared';
import { api } from '../api/client';
import { useNow } from '../api/useRun';
import { formatDuration, formatTime } from '../lib/format';
import { ArtifactViewer } from './ArtifactViewer';
import { StatusBadge } from './StatusBadge';

interface Props {
  run: RunDTO;
  task: TaskDTO;
  attempts: AttemptDTO[];
  busy: boolean;
  act: (fn: () => Promise<RunDetailDTO>) => Promise<boolean>;
}

const ACTIVE_RUN = new Set(['RUNNING', 'PAUSED', 'NEEDS_ATTENTION']);
/** Task states that offer human actions. */
const ACTIONABLE = new Set(['AWAITING_APPROVAL', 'FAILED', 'PENDING']);

/** Inspector for one task plus its human-in-the-loop controls. */
export function TaskPanel({ run, task, attempts, busy, act }: Props) {
  const [mode, setMode] = useState<'none' | 'reject' | 'edit'>('none');
  const [feedback, setFeedback] = useState('');
  const [summary, setSummary] = useState('');
  const now = useNow(task.status === 'RETRY_WAIT' || task.status === 'RUNNING');

  useEffect(() => {
    setMode('none');
    setFeedback('');
  }, [task.key, task.status]);

  const canAct = ACTIVE_RUN.has(run.status) && ACTIONABLE.has(task.status);
  const own = attempts.filter((a) => a.taskId === task.id);
  const retryIn = task.status === 'RETRY_WAIT' && task.nextRetryAt ? Math.max(0, Math.ceil((Date.parse(task.nextRetryAt) - now) / 1000)) : null;
  const running = own.find((a) => a.status === 'RUNNING');

  const openEdit = () => {
    setSummary(task.output?.summary ?? '');
    setMode('edit');
  };

  return (
    <aside className="card task-panel">
      <div className="task-head">
        <div>
          <div className="muted small">{AGENT_LABELS[task.agentType]}</div>
          <h3>{task.name}</h3>
          <code className="muted small">{task.key}</code>
        </div>
        <StatusBadge status={task.status} />
      </div>

      <dl className="facts">
        <div>
          <dt>Attempt</dt>
          <dd>
            {task.attempt}/{task.maxAttempts}
          </dd>
        </div>
        <div>
          <dt>Revisions</dt>
          <dd>{task.revision}</dd>
        </div>
        <div>
          <dt>Gate</dt>
          <dd>{task.requiresApproval ? 'Human approval' : '—'}</dd>
        </div>
        <div>
          <dt>Depends on</dt>
          <dd>{task.dependsOn.length > 0 ? task.dependsOn.join(', ') : '—'}</dd>
        </div>
      </dl>

      <p className="task-description">{task.description}</p>

      {running && (
        <div className="notice info">
          Agent working… {formatDuration(now - Date.parse(running.startedAt))}
        </div>
      )}
      {retryIn !== null && <div className="notice warn">Automatic retry in {retryIn}s (exponential backoff with jitter).</div>}
      {task.error && task.status !== 'SUCCEEDED' && (
        <div className={`notice ${task.status === 'FAILED' ? 'bad' : 'warn'}`}>
          <strong>{task.error.code}</strong> {task.error.retryable ? '(transient)' : '(non-retryable)'}
          <div>{task.error.message}</div>
        </div>
      )}
      {task.feedback && (
        <div className="notice human">
          <strong>Reviewer feedback (revision {task.revision})</strong>
          <div>{task.feedback}</div>
        </div>
      )}

      {/* ---------- Human-in-the-loop actions ---------- */}
      {canAct && (
        // A disabled fieldset disables every control inside it while a command is in flight.
        <fieldset className="hitl" disabled={busy}>
          {task.status === 'AWAITING_APPROVAL' && (
            <>
              <p className="small">
                This task is an <strong>approval gate</strong>: downstream work waits for your decision.
              </p>
              <div className="actions">
                <button type="button" className="btn primary" onClick={() => void act(() => api.approveTask(run.id, task.key))}>
                  Approve
                </button>
                <button type="button" className="btn" onClick={() => setMode('reject')}>
                  Reject with feedback
                </button>
                <button type="button" className="btn ghost" onClick={openEdit}>
                  Edit output
                </button>
              </div>
            </>
          )}
          {task.status === 'FAILED' && (
            <>
              <p className="small">Automatic retries are exhausted. Choose how to continue:</p>
              <div className="actions">
                <button type="button" className="btn primary" onClick={() => void act(() => api.retryTask(run.id, task.key))}>
                  Retry
                </button>
                <button type="button" className="btn" onClick={() => void act(() => api.skipTask(run.id, task.key))}>
                  Skip
                </button>
                <button type="button" className="btn ghost" onClick={openEdit}>
                  Provide output manually
                </button>
              </div>
            </>
          )}
          {task.status === 'PENDING' && (
            <div className="actions">
              <button type="button" className="btn ghost" onClick={() => void act(() => api.skipTask(run.id, task.key))}>
                Skip this task
              </button>
            </div>
          )}

          {mode === 'reject' && (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => api.rejectTask(run.id, task.key, feedback)).then((ok) => ok && setMode('none'));
              }}
            >
              <textarea
                className="input"
                rows={3}
                placeholder="What should the agent change?"
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                autoFocus
              />
              <div className="actions">
                <button type="submit" className="btn primary" disabled={feedback.trim().length < 3}>
                  Send back for revision
                </button>
                <button type="button" className="btn ghost" onClick={() => setMode('none')}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {mode === 'edit' && (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => api.editOutput(run.id, task.key, { summary })).then((ok) => ok && setMode('none'));
              }}
            >
              <textarea
                className="input"
                rows={5}
                placeholder="Summary handed to downstream agents"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                autoFocus
              />
              <p className="muted small">Existing files are kept. The task is marked succeeded with human-provided output.</p>
              <div className="actions">
                <button type="submit" className="btn primary" disabled={summary.trim().length === 0}>
                  Save output & continue
                </button>
                <button type="button" className="btn ghost" onClick={() => setMode('none')}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </fieldset>
      )}

      {task.output && (
        <section className="task-output">
          <h4>
            Output {task.outputSource === 'human' && <span className="tag human">by human</span>}
            {task.output.verdict && <span className={`tag verdict-${task.output.verdict.toLowerCase()}`}>{task.output.verdict}</span>}
          </h4>
          <div className="summary">{task.output.summary}</div>
          {task.output.notes.length > 0 && (
            <ul className="notes">
              {task.output.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
          <ArtifactViewer runId={run.id} paths={task.output.artifactPaths} emptyText="No files produced." />
        </section>
      )}

      {own.length > 0 && (
        <section>
          <h4>Attempts</h4>
          <table className="table compact">
            <thead>
              <tr>
                <th>#</th>
                <th>Status</th>
                <th>Started</th>
                <th>Duration</th>
                <th>Tokens</th>
              </tr>
            </thead>
            <tbody>
              {own.map((a) => (
                <tr key={a.id} title={a.error ? `${a.error.code}: ${a.error.message}` : undefined}>
                  <td>
                    {a.attempt}
                    {a.revision > 0 ? ` · r${a.revision}` : ''}
                  </td>
                  <td className={`attempt-${a.status.toLowerCase()}`}>{a.status.toLowerCase()}</td>
                  <td>{formatTime(a.startedAt)}</td>
                  <td>{formatDuration(a.durationMs)}</td>
                  <td>{a.inputTokens !== null ? `${a.inputTokens}/${a.outputTokens}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </aside>
  );
}
