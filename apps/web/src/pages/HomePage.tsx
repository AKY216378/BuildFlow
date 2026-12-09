import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { AgentMode, MockScenario, RunSummaryDTO, ServerConfigDTO } from '@buildflow/shared';
import { api, ApiError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { formatRelative } from '../lib/format';

const EXAMPLES = [
  'Build an expense management application with budgets, receipts upload and monthly reports.',
  'Build a clinic appointment booking system with doctor schedules, SMS reminders and an admin dashboard.',
  'Build a real-time collaborative kanban board with teams, comments and activity history.',
];

const SCENARIOS: Record<MockScenario, string> = {
  happy: 'Happy path — every agent succeeds',
  flaky: 'Flaky — transient failures, recovered by automatic retries',
  hard_failure: 'Hard failure — backend keeps failing until a human steps in',
};

export function HomePage() {
  const navigate = useNavigate();
  const [config, setConfig] = useState<ServerConfigDTO | null>(null);
  const [runs, setRuns] = useState<RunSummaryDTO[] | null>(null);
  const [prompt, setPrompt] = useState('');
  const [agentMode, setAgentMode] = useState<AgentMode>('mock');
  const [scenario, setScenario] = useState<MockScenario>('happy');
  const [maxConcurrency, setMaxConcurrency] = useState(3);
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .config()
      .then((c) => {
        setConfig(c);
        setAgentMode(c.defaultAgentMode);
      })
      .catch((err: Error) => setError(err.message));
    let cancelled = false;
    const load = () =>
      api
        .listRuns()
        .then((r) => !cancelled && setRuns(r))
        .catch(() => undefined);
    void load();
    const id = setInterval(load, 4000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const run = await api.createRun({
        prompt,
        options: { agentMode, maxConcurrency, maxAttempts, mockScenario: scenario },
      });
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? [err.message, ...err.details].join(' — ') : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="home">
      <section className="hero">
        <h1>Describe a project. Watch specialised agents build it.</h1>
        <p className="muted">
          A planner turns your brief into a dependency graph of tasks. The orchestrator runs independent tasks in parallel,
          retries failures with backoff, checkpoints every step, and stops for you at approval gates.
        </p>
      </section>

      <form className="card new-run" onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span>Project brief</span>
          <textarea
            className="input"
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Build an expense management application…"
            maxLength={4000}
            required
          />
        </label>
        <div className="examples">
          {EXAMPLES.map((ex) => (
            <button type="button" key={ex} className="chip" onClick={() => setPrompt(ex)}>
              {ex.split(' with ')[0]}
            </button>
          ))}
        </div>

        <div className="form-grid">
          <label className="field">
            <span>Agents</span>
            <select className="input" value={agentMode} onChange={(e) => setAgentMode(e.target.value as AgentMode)}>
              <option value="mock">Mock agents (instant, deterministic)</option>
              <option value="gemini" disabled={!config?.geminiAvailable}>
                Gemini {config?.geminiModel ? `(${config.geminiModel})` : '(not configured)'}
              </option>
            </select>
          </label>
          {agentMode === 'mock' && (
            <label className="field">
              <span>Scenario</span>
              <select className="input" value={scenario} onChange={(e) => setScenario(e.target.value as MockScenario)}>
                {Object.entries(SCENARIOS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span>Max parallel tasks</span>
            <select className="input" value={maxConcurrency} onChange={(e) => setMaxConcurrency(Number(e.target.value))}>
              {Array.from({ length: config?.limits.maxConcurrency ?? 4 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Attempts per task</span>
            <select className="input" value={maxAttempts} onChange={(e) => setMaxAttempts(Number(e.target.value))}>
              {Array.from({ length: config?.limits.maxAttempts ?? 5 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
        {agentMode === 'gemini' && (
          <p className="muted small">
            Gemini free tier allows only a few requests per minute; calls are throttled on the server, so a run takes a few minutes.
          </p>
        )}
        {error && <div className="notice bad">{error}</div>}
        <div className="actions end">
          <button type="submit" className="btn primary" disabled={busy || prompt.trim().length < 10}>
            {busy ? 'Starting…' : 'Plan project'}
          </button>
        </div>
      </form>

      <section className="card">
        <h2>Runs</h2>
        {runs === null ? (
          <p className="muted">Loading…</p>
        ) : runs.length === 0 ? (
          <p className="muted">No runs yet — describe a project above.</p>
        ) : (
          <table className="table runs">
            <thead>
              <tr>
                <th>Project</th>
                <th>Status</th>
                <th>Progress</th>
                <th>Agents</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const done = (run.taskCounts.SUCCEEDED ?? 0) + (run.taskCounts.SKIPPED ?? 0);
                return (
                  <tr key={run.id}>
                    <td className="run-prompt">
                      <Link to={`/runs/${run.id}`}>{run.prompt}</Link>
                    </td>
                    <td>
                      <StatusBadge status={run.status} size="sm" />
                    </td>
                    <td>
                      {run.taskTotal > 0 ? (
                        <div className="progress small" title={`${done}/${run.taskTotal}`}>
                          <div style={{ width: `${(done / run.taskTotal) * 100}%` }} />
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>{run.options.agentMode}</td>
                    <td className="muted">{formatRelative(run.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
