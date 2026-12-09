import type {
  ArtifactInfo,
  CreateRunRequest,
  EditOutputRequest,
  PlanSpec,
  RunDetailDTO,
  RunReport,
  RunSummaryDTO,
  ServerConfigDTO,
} from '@buildflow/shared';

/** Empty in development (Vite proxy); the deployed backend URL in production. */
export const API_BASE = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the BuildFlow server. Is it running?');
  }
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const err = (data as { error?: { message?: string; details?: string[] } } | undefined)?.error;
    throw new ApiError(res.status, err?.message ?? `Request failed (${res.status})`, err?.details ?? []);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  config: () => request<ServerConfigDTO>('GET', '/api/config'),
  listRuns: () => request<RunSummaryDTO[]>('GET', '/api/runs'),
  createRun: (body: CreateRunRequest) => request<RunSummaryDTO>('POST', '/api/runs', body),
  getRun: (runId: string) => request<RunDetailDTO>('GET', `/api/runs/${enc(runId)}`),

  updatePlan: (runId: string, plan: PlanSpec) => request<RunDetailDTO>('PUT', `/api/runs/${enc(runId)}/plan`, plan),
  approvePlan: (runId: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/plan/approve`),
  regeneratePlan: (runId: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/plan/regenerate`),

  pause: (runId: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/pause`),
  resume: (runId: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/resume`),
  cancel: (runId: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/cancel`),

  approveTask: (runId: string, key: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/tasks/${enc(key)}/approve`),
  rejectTask: (runId: string, key: string, feedback: string) =>
    request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/tasks/${enc(key)}/reject`, { feedback }),
  retryTask: (runId: string, key: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/tasks/${enc(key)}/retry`),
  skipTask: (runId: string, key: string) => request<RunDetailDTO>('POST', `/api/runs/${enc(runId)}/tasks/${enc(key)}/skip`),
  editOutput: (runId: string, key: string, body: EditOutputRequest) =>
    request<RunDetailDTO>('PUT', `/api/runs/${enc(runId)}/tasks/${enc(key)}/output`, body),

  artifacts: (runId: string) => request<ArtifactInfo[]>('GET', `/api/runs/${enc(runId)}/artifacts`),
  artifactContent: async (runId: string, path: string) => {
    const res = await fetch(`${API_BASE}/api/runs/${enc(runId)}/artifacts/${path.split('/').map(enc).join('/')}`);
    if (!res.ok) throw new ApiError(res.status, `Could not load ${path}`);
    return res.text();
  },
  report: (runId: string) => request<RunReport>('GET', `/api/runs/${enc(runId)}/report`),
  reportMarkdownUrl: (runId: string) => `${API_BASE}/api/runs/${enc(runId)}/report.md`,
  eventsUrl: (runId: string) => `${API_BASE}/api/runs/${enc(runId)}/events`,
};
