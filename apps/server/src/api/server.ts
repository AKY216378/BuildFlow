import cors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { ZodError } from 'zod';
import {
  CreateRunRequestSchema,
  EditOutputRequestSchema,
  MAX_ATTEMPTS_LIMIT,
  MAX_CONCURRENCY_LIMIT,
  RejectTaskRequestSchema,
  type AgentMode,
  type RunEvent,
  type ServerConfigDTO,
} from '@buildflow/shared';
import { ValidationError } from '../engine/errors';
import type { Orchestrator } from '../engine/orchestrator';
import { renderReportMarkdown } from '../report/report';
import type { Workspace } from '../workspace/workspace';

export interface ServerOptions {
  orchestrator: Orchestrator;
  workspace: Workspace;
  corsOrigins: string[];
  logLevel: string;
  gemini: { model: string } | null;
  defaultAgentMode: AgentMode;
  /** SSE heartbeat interval; keeps proxies (Render, Vercel rewrites) from closing idle streams. */
  heartbeatMs?: number;
}

interface RunParams {
  runId: string;
}
interface TaskParams extends RunParams {
  taskKey: string;
}

function errorBody(code: string, message: string, details?: string[]) {
  return { error: { code, message, ...(details && details.length > 0 ? { details } : {}) } };
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const { orchestrator, workspace } = options;
  const app = Fastify({
    logger: options.logLevel === 'silent' ? false : { level: options.logLevel },
    bodyLimit: 2 * 1024 * 1024,
    // Open SSE streams must not keep the process alive on shutdown.
    forceCloseConnections: true,
  });

  await app.register(cors, {
    origin: options.corsOrigins.includes('*') ? true : options.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      const details = error.issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`);
      return reply.status(400).send(errorBody('VALIDATION_ERROR', 'Request validation failed', details));
    }
    if (error instanceof ValidationError) {
      return reply.status(400).send(errorBody('VALIDATION_ERROR', error.message, error.details));
    }
    const status = typeof (error as { statusCode?: unknown }).statusCode === 'number' ? (error as { statusCode: number }).statusCode : 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'Unhandled error');
      return reply.status(500).send(errorBody('INTERNAL', 'Internal server error'));
    }
    const code = status === 404 ? 'NOT_FOUND' : status === 409 ? 'CONFLICT' : 'BAD_REQUEST';
    return reply.status(status).send(errorBody(code, (error as Error).message));
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send(errorBody('NOT_FOUND', `Route ${request.method} ${request.url} not found`));
  });

  /* ---------------- meta ---------------- */

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/config', async (): Promise<ServerConfigDTO> => ({
    geminiAvailable: options.gemini !== null,
    geminiModel: options.gemini?.model ?? null,
    defaultAgentMode: options.defaultAgentMode,
    limits: { maxConcurrency: MAX_CONCURRENCY_LIMIT, maxAttempts: MAX_ATTEMPTS_LIMIT },
  }));

  /* ---------------- runs ---------------- */

  app.get('/api/runs', async () => orchestrator.listRuns());

  app.post('/api/runs', async (request, reply) => {
    const body = CreateRunRequestSchema.parse(request.body ?? {});
    const run = orchestrator.createRun({ prompt: body.prompt, options: body.options });
    return reply.status(201).send(run);
  });

  app.get<{ Params: RunParams }>('/api/runs/:runId', async (request) => orchestrator.getRunDetail(request.params.runId));

  /* ---------------- plan ---------------- */

  app.put<{ Params: RunParams }>('/api/runs/:runId/plan', async (request) => {
    orchestrator.updatePlan(request.params.runId, request.body);
    return orchestrator.getRunDetail(request.params.runId);
  });
  app.post<{ Params: RunParams }>('/api/runs/:runId/plan/approve', async (request) => {
    orchestrator.approvePlan(request.params.runId);
    return orchestrator.getRunDetail(request.params.runId);
  });
  app.post<{ Params: RunParams }>('/api/runs/:runId/plan/regenerate', async (request) => {
    orchestrator.regeneratePlan(request.params.runId);
    return orchestrator.getRunDetail(request.params.runId);
  });

  /* ---------------- run control ---------------- */

  app.post<{ Params: RunParams }>('/api/runs/:runId/pause', async (request) => {
    orchestrator.pauseRun(request.params.runId);
    return orchestrator.getRunDetail(request.params.runId);
  });
  app.post<{ Params: RunParams }>('/api/runs/:runId/resume', async (request) => {
    orchestrator.resumeRun(request.params.runId);
    return orchestrator.getRunDetail(request.params.runId);
  });
  app.post<{ Params: RunParams }>('/api/runs/:runId/cancel', async (request) => {
    orchestrator.cancelRun(request.params.runId);
    return orchestrator.getRunDetail(request.params.runId);
  });

  /* ---------------- task HITL ---------------- */

  app.post<{ Params: TaskParams }>('/api/runs/:runId/tasks/:taskKey/approve', async (request) =>
    orchestrator.approveTask(request.params.runId, request.params.taskKey),
  );
  app.post<{ Params: TaskParams }>('/api/runs/:runId/tasks/:taskKey/reject', async (request) => {
    const body = RejectTaskRequestSchema.parse(request.body ?? {});
    return orchestrator.rejectTask(request.params.runId, request.params.taskKey, body.feedback);
  });
  app.post<{ Params: TaskParams }>('/api/runs/:runId/tasks/:taskKey/retry', async (request) =>
    orchestrator.retryTask(request.params.runId, request.params.taskKey),
  );
  app.post<{ Params: TaskParams }>('/api/runs/:runId/tasks/:taskKey/skip', async (request) =>
    orchestrator.skipTask(request.params.runId, request.params.taskKey),
  );
  app.put<{ Params: TaskParams }>('/api/runs/:runId/tasks/:taskKey/output', async (request) => {
    const body = EditOutputRequestSchema.parse(request.body ?? {});
    return orchestrator.editTaskOutput(request.params.runId, request.params.taskKey, body);
  });

  /* ---------------- events (SSE) ---------------- */

  app.get<{ Params: RunParams; Querystring: { after?: string } }>('/api/runs/:runId/events', (request, reply) => {
    const { runId } = request.params;
    const headerId = Number(request.headers['last-event-id']);
    const queryId = Number(request.query.after);
    const lastEventId = Number.isFinite(headerId) && headerId > 0 ? headerId : Number.isFinite(queryId) && queryId > 0 ? queryId : 0;
    // Throws NotFoundError (-> 404) before the stream is opened.
    const backlog = orchestrator.listEvents(runId, lastEventId);
    streamEvents(reply, orchestrator, runId, backlog, options.heartbeatMs ?? 15_000);
  });

  /* ---------------- artifacts & report ---------------- */

  app.get<{ Params: RunParams }>('/api/runs/:runId/artifacts', async (request) => {
    orchestrator.getRun(request.params.runId);
    return workspace.listArtifacts(request.params.runId);
  });

  app.get<{ Params: RunParams & { '*': string } }>('/api/runs/:runId/artifacts/*', async (request, reply) => {
    orchestrator.getRun(request.params.runId);
    const content = workspace.readArtifact(request.params.runId, request.params['*']);
    return reply.type('text/plain; charset=utf-8').header('x-content-type-options', 'nosniff').send(content);
  });

  app.get<{ Params: RunParams }>('/api/runs/:runId/report', async (request) => orchestrator.getReport(request.params.runId));

  app.get<{ Params: RunParams }>('/api/runs/:runId/report.md', async (request, reply) => {
    const markdown = renderReportMarkdown(orchestrator.getReport(request.params.runId));
    return reply
      .type('text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="buildflow-report-${request.params.runId}.md"`)
      .send(markdown);
  });

  return app;
}

/**
 * Server-Sent Events: replays the persisted backlog after `Last-Event-ID`, then streams live
 * events. Everything here is synchronous until the stream is open, so no event can slip
 * between the backlog query and the live subscription; ids are de-duplicated regardless.
 */
function streamEvents(reply: FastifyReply, orchestrator: Orchestrator, runId: string, backlog: RunEvent[], heartbeatMs: number) {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>), // keeps CORS headers added by @fastify/cors
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let lastSent = 0;
  const send = (event: RunEvent) => {
    if (event.id <= lastSent || raw.destroyed) return;
    lastSent = event.id;
    raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  raw.write('retry: 2000\n\n');
  backlog.forEach(send);
  const unsubscribe = orchestrator.bus.subscribe(runId, send);
  const heartbeat = setInterval(() => {
    if (!raw.destroyed) raw.write(': ping\n\n');
  }, heartbeatMs);

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  raw.on('close', cleanup);
  raw.on('error', cleanup);
}
