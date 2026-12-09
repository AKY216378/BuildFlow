import { useEffect, useState } from 'react';
import { AGENT_LABELS, type RunReport } from '@buildflow/shared';
import { api } from '../api/client';
import { formatDuration, formatTime } from '../lib/format';
import { StatusBadge } from './StatusBadge';

/** Final execution report (or a live snapshot while the run is in progress). */
export function ReportView({ runId, refreshKey }: { runId: string; refreshKey: string }) {
  const [report, setReport] = useState<RunReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .report(runId)
      .then((r) => !cancelled && (setReport(r), setError(null)))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [runId, refreshKey]);

  if (error) return <p className="error-text">{error}</p>;
  if (!report) return <p className="muted">Loading report…</p>;

  const live = !['COMPLETED', 'FAILED', 'CANCELLED'].includes(report.status);
  const metrics: Array<[string, string, string?]> = [
    ['Wall clock', formatDuration(report.wallClockMs), 'includes time waiting for humans'],
    ['Busy time', formatDuration(report.busyMs), 'at least one agent working'],
    ['Parallel speedup', report.parallelSpeedup !== null ? `${report.parallelSpeedup}×` : '—', 'sum of task time ÷ busy time'],
    ['Peak concurrency', String(report.peakConcurrency), 'tasks running at once'],
    ['Attempts', String(report.totals.attempts), `${report.totals.retries} automatic retries`],
    ['Failures recovered', String(report.totals.recoveredFailures)],
    ['Tokens in / out', `${report.totals.inputTokens.toLocaleString()} / ${report.totals.outputTokens.toLocaleString()}`],
    ['Verdict', report.verdict ?? '—', 'from the reviewer agent'],
  ];

  return (
    <div className="report">
      <div className="report-head">
        <div>
          <StatusBadge status={report.status} /> {live && <span className="muted small">live snapshot — final report is generated when the run ends</span>}
        </div>
        <a className="btn ghost" href={api.reportMarkdownUrl(runId)} download>
          Download Markdown
        </a>
      </div>

      <div className="metrics">
        {metrics.map(([label, value, hint]) => (
          <div className="metric" key={label}>
            <div className="metric-value">{value}</div>
            <div className="metric-label">{label}</div>
            {hint && <div className="metric-hint">{hint}</div>}
          </div>
        ))}
      </div>

      <h4>Critical path · {formatDuration(report.criticalPath.durationMs)}</h4>
      <div className="critical-path">
        {report.criticalPath.taskKeys.map((k, i) => (
          <span key={k}>
            {i > 0 && <span className="arrow">→</span>}
            <code>{k}</code>
          </span>
        ))}
      </div>

      <h4>Tasks</h4>
      <table className="table">
        <thead>
          <tr>
            <th>Task</th>
            <th>Agent</th>
            <th>Status</th>
            <th>Attempts</th>
            <th>Active time</th>
            <th>Output</th>
          </tr>
        </thead>
        <tbody>
          {report.tasks.map((t) => (
            <tr key={t.key}>
              <td>
                {t.name}
                {t.revisions > 0 && <span className="muted small"> · {t.revisions} revision(s)</span>}
              </td>
              <td>{AGENT_LABELS[t.agentType]}</td>
              <td>
                <StatusBadge status={t.status} size="sm" />
              </td>
              <td>{t.attempts}</td>
              <td>{formatDuration(t.activeMs)}</td>
              <td>{t.outputSource === 'human' ? 'human' : t.artifactPaths.length > 0 ? `${t.artifactPaths.length} file(s)` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h4>Human interventions</h4>
      {report.humanInterventions.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul className="interventions">
          {report.humanInterventions.map((h, i) => (
            <li key={i}>
              <time>{formatTime(h.at)}</time> <strong>{h.action.replace(/_/g, ' ')}</strong>
              {h.taskKey && <code> {h.taskKey}</code>}
              {h.detail && <span className="muted"> — {h.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
