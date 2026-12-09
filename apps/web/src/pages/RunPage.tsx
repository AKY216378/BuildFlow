import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { PlanSpec, RunDetailDTO } from '@buildflow/shared';
import { api, ApiError } from '../api/client';
import { useRun } from '../api/useRun';
import { ArtifactViewer } from '../components/ArtifactViewer';
import { DagView } from '../components/DagView';
import { PlanReview } from '../components/PlanReview';
import { ReportView } from '../components/ReportView';
import { StatusBadge } from '../components/StatusBadge';
import { TaskPanel } from '../components/TaskPanel';
import { Timeline } from '../components/Timeline';

type Tab = 'activity' | 'report' | 'files';
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

export function RunPage() {
  const { runId = '' } = useParams();
  const { detail, setDetail, events, error: loadError, stream } = useRun(runId);
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('activity');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);

  /** Runs a command; the response (fresh run detail) replaces local state immediately. */
  const act = async (fn: () => Promise<RunDetailDTO>): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    try {
      setDetail(await fn());
      return true;
    } catch (err) {
      setActionError(err instanceof ApiError ? [err.message, ...err.details].join(' — ') : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const run = detail?.run;
  const tasks = detail?.tasks ?? [];

  // Default selection: whatever needs a human, else whatever is running.
  useEffect(() => {
    if (tasks.length === 0) return;
    if (selected && tasks.some((t) => t.key === selected)) return;
    const pick =
      tasks.find((t) => t.status === 'FAILED' || t.status === 'AWAITING_APPROVAL') ??
      tasks.find((t) => t.status === 'RUNNING') ??
      tasks[0]!;
    setSelected(pick.key);
  }, [tasks, selected]);

  const filesKey = `${events.length}`;
  useEffect(() => {
    if (tab !== 'files' || !runId) return;
    api
      .artifacts(runId)
      .then((list) => setFiles(list.map((a) => a.path)))
      .catch(() => setFiles([]));
  }, [tab, runId, filesKey]);

  const blockers = useMemo(() => tasks.filter((t) => t.status === 'FAILED' || t.status === 'AWAITING_APPROVAL'), [tasks]);

  if (loadError && !detail) {
    return (
      <div className="empty">
        {loadError} <Link to="/">Back to runs</Link>
      </div>
    );
  }
  if (!detail || !run) return <div className="empty">Loading run…</div>;

  const task = tasks.find((t) => t.key === selected) ?? null;
  const done = tasks.filter((t) => t.status === 'SUCCEEDED' || t.status === 'SKIPPED').length;
  const terminal = TERMINAL.has(run.status);

  return (
    <div className="run-page">
      <div className="run-header">
        <div className="run-title">
          <Link to="/" className="muted small">
            ← All runs
          </Link>
          <h1 title={run.prompt}>{run.prompt}</h1>
          <div className="run-meta">
            <StatusBadge status={run.status} />
            <span className="chip static">{run.options.agentMode === 'gemini' ? 'Gemini agents' : `Mock · ${run.options.mockScenario}`}</span>
            <span className="chip static">max {run.options.maxConcurrency} parallel</span>
            <span className="chip static">{run.options.maxAttempts} attempts/task</span>
            <span className={`stream stream-${stream}`} title="Live event stream">
              {stream === 'live' ? 'live' : stream}
            </span>
          </div>
        </div>
        <div className="actions">
          {run.status === 'RUNNING' && (
            <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.pause(run.id))}>
              Pause
            </button>
          )}
          {run.status === 'PAUSED' && (
            <button type="button" className="btn primary" disabled={busy} onClick={() => void act(() => api.resume(run.id))}>
              Resume
            </button>
          )}
          {!terminal && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Cancel this run? In-flight agents are aborted.')) void act(() => api.cancel(run.id));
              }}
            >
              Cancel run
            </button>
          )}
        </div>
      </div>

      {actionError && (
        <div className="notice bad dismissible">
          {actionError}
          <button type="button" className="btn tiny ghost" onClick={() => setActionError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {run.status === 'NEEDS_ATTENTION' && (
        <div className="notice warn attention">
          <strong>Waiting for you.</strong> Nothing else can run until you act on:
          {blockers.map((b) => (
            <button type="button" key={b.key} className="chip" onClick={() => setSelected(b.key)}>
              {b.name} · {b.status === 'FAILED' ? 'failed' : 'awaiting approval'}
            </button>
          ))}
        </div>
      )}
      {run.status === 'PAUSED' && <div className="notice info">Paused: running agents finish their current attempt; nothing new starts.</div>}
      {run.status === 'FAILED' && run.error && <div className="notice bad">Planning failed: {run.error}</div>}

      {run.status === 'PLANNING' && (
        <div className="card planning">
          <div className="spinner" aria-hidden />
          <div>
            <h2>Planner agent is decomposing the project…</h2>
            <p className="muted">It will propose a task graph for you to review before anything executes.</p>
          </div>
        </div>
      )}

      {run.status === 'AWAITING_PLAN_APPROVAL' && run.plan && (
        <PlanReview
          run={run}
          busy={busy}
          onSave={(plan: PlanSpec) => act(() => api.updatePlan(run.id, plan))}
          onApprove={async (edited) => {
            if (edited && !(await act(() => api.updatePlan(run.id, edited)))) return;
            await act(() => api.approvePlan(run.id));
          }}
          onRegenerate={async () => {
            await act(() => api.regeneratePlan(run.id));
          }}
        />
      )}

      {tasks.length > 0 && (
        <div className="run-grid">
          <div className="run-main">
            <section className="card">
              <div className="card-head">
                <h2>Execution graph</h2>
                <div className="progress-wrap">
                  <span className="muted small">
                    {done}/{tasks.length} done
                  </span>
                  <div className="progress">
                    <div style={{ width: `${(done / tasks.length) * 100}%` }} />
                  </div>
                </div>
              </div>
              <DagView nodes={tasks} selectedKey={selected} onSelect={setSelected} />
              <div className="legend">
                {['PENDING', 'RUNNING', 'RETRY_WAIT', 'AWAITING_APPROVAL', 'SUCCEEDED', 'FAILED', 'SKIPPED'].map((s) => (
                  <span key={s} className={`legend-item status-${s.toLowerCase()}`}>
                    <span className="badge-dot" /> {s.replace('_', ' ').toLowerCase()}
                  </span>
                ))}
              </div>
            </section>

            <section className="card">
              <div className="tabs" role="tablist">
                {(['activity', 'report', 'files'] as Tab[]).map((t) => (
                  <button key={t} type="button" role="tab" aria-selected={tab === t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
                    {t === 'activity' ? `Activity (${events.length})` : t === 'report' ? (terminal ? 'Report' : 'Report (live)') : 'Files'}
                  </button>
                ))}
              </div>
              {tab === 'activity' && <Timeline events={events} onSelectTask={setSelected} />}
              {tab === 'report' && <ReportView runId={run.id} refreshKey={`${run.status}:${events.length}`} />}
              {tab === 'files' && <ArtifactViewer runId={run.id} paths={files} emptyText="No files yet." />}
            </section>
          </div>
          {task && <TaskPanel run={run} task={task} attempts={detail.attempts} busy={busy} act={act} />}
        </div>
      )}

      {tasks.length === 0 && run.status !== 'PLANNING' && run.status !== 'AWAITING_PLAN_APPROVAL' && (
        <section className="card">
          <h2>Activity</h2>
          <Timeline events={events} />
        </section>
      )}
    </div>
  );
}
