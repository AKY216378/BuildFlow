import { useEffect, useState } from 'react';
import { api } from '../api/client';

/** File list + inline viewer for run-relative artifact paths. */
export function ArtifactViewer({ runId, paths, emptyText = 'No files.' }: { runId: string; paths: string[]; emptyText?: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const [content, setContent] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setContent('');
    setError(null);
    api
      .artifactContent(runId, open)
      .then((text) => !cancelled && setContent(text))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [runId, open]);

  if (paths.length === 0) return <p className="muted small">{emptyText}</p>;

  return (
    <div className="artifacts">
      <ul className="file-list">
        {paths.map((p) => (
          <li key={p}>
            <button type="button" className={`file ${open === p ? 'active' : ''}`} onClick={() => setOpen(open === p ? null : p)}>
              {p}
            </button>
          </li>
        ))}
      </ul>
      {open && (
        <div className="file-view">
          <div className="file-view-head">
            <code>{open}</code>
            <button type="button" className="btn tiny ghost" onClick={() => setOpen(null)}>
              Close
            </button>
          </div>
          {error ? <p className="error-text">{error}</p> : <pre>{content || 'Loading…'}</pre>}
        </div>
      )}
    </div>
  );
}
