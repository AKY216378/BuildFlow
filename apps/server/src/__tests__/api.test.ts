import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { RunDetailDTO, RunDTO, RunEvent } from '@buildflow/shared';
import { buildServer } from '../api/server';
import { createHarness, options, type Harness } from './helpers';

let h: Harness | undefined;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  h?.close();
  app = undefined;
  h = undefined;
});

async function setup(heartbeatMs = 15_000) {
  h = createHarness();
  app = await buildServer({
    orchestrator: h.orchestrator,
    workspace: h.workspace,
    corsOrigins: ['http://localhost:5173'],
    logLevel: 'silent',
    gemini: null,
    defaultAgentMode: 'mock',
    heartbeatMs,
  });
  return app;
}

const prompt = 'Build an expense management application';

describe('REST API', () => {
  it('exposes health and config', async () => {
    const server = await setup();
    expect((await server.inject('/api/health')).json()).toEqual({ ok: true });
    expect((await server.inject('/api/config')).json()).toMatchObject({ geminiAvailable: false, defaultAgentMode: 'mock' });
  });

  it('validates input (400) and unknown resources (404)', async () => {
    const server = await setup();
    const bad = await server.inject({ method: 'POST', url: '/api/runs', payload: { prompt: 'short' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');

    const badOptions = await server.inject({ method: 'POST', url: '/api/runs', payload: { prompt, options: { maxConcurrency: 99 } } });
    expect(badOptions.statusCode).toBe(400);

    const gemini = await server.inject({ method: 'POST', url: '/api/runs', payload: { prompt, options: { agentMode: 'gemini' } } });
    expect(gemini.statusCode).toBe(400);
    expect(gemini.json().error.message).toMatch(/GEMINI_API_KEY/);

    expect((await server.inject('/api/runs/nope')).statusCode).toBe(404);
    expect((await server.inject('/api/nothing')).statusCode).toBe(404);
  });

  it('drives a full run: create -> approve plan -> approval gate -> report', async () => {
    const server = await setup();
    const created = await server.inject({ method: 'POST', url: '/api/runs', payload: { prompt } });
    expect(created.statusCode).toBe(201);
    const run = created.json<RunDTO>();
    expect(run.options).toMatchObject({ agentMode: 'mock', maxConcurrency: 3, maxAttempts: 3, mockScenario: 'happy' });

    await h!.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    const approved = await server.inject({ method: 'POST', url: `/api/runs/${run.id}/plan/approve` });
    expect(approved.json<RunDetailDTO>().run.status).toBe('RUNNING');
    expect(approved.json<RunDetailDTO>().tasks).toHaveLength(7);

    // Illegal transition -> 409 with a readable message.
    const again = await server.inject({ method: 'POST', url: `/api/runs/${run.id}/plan/approve` });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('CONFLICT');

    await h!.waitForTask(run.id, 'final_verification', 'AWAITING_APPROVAL');
    const shortFeedback = await server.inject({
      method: 'POST',
      url: `/api/runs/${run.id}/tasks/final_verification/reject`,
      payload: { feedback: 'no' },
    });
    expect(shortFeedback.statusCode).toBe(400);
    const approve = await server.inject({ method: 'POST', url: `/api/runs/${run.id}/tasks/final_verification/approve` });
    expect(approve.statusCode).toBe(200);
    await h!.waitForRun(run.id, 'COMPLETED');

    const list = (await server.inject('/api/runs')).json<Array<RunDTO & { taskTotal: number }>>();
    expect(list[0]).toMatchObject({ id: run.id, status: 'COMPLETED', taskTotal: 7 });

    const artifacts = (await server.inject(`/api/runs/${run.id}/artifacts`)).json<Array<{ path: string }>>();
    expect(artifacts.length).toBeGreaterThan(5);
    const file = await server.inject(`/api/runs/${run.id}/artifacts/${artifacts[0]!.path}`);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toMatch(/text\/plain/);
    const traversal = await server.inject(`/api/runs/${run.id}/artifacts/..%2F..%2Ftest.db`);
    expect(traversal.statusCode).toBe(400);
    expect((await server.inject(`/api/runs/${run.id}/artifacts/requirements_analysis/missing.md`)).statusCode).toBe(404);

    const report = (await server.inject(`/api/runs/${run.id}/report`)).json();
    expect(report).toMatchObject({ status: 'COMPLETED', verdict: 'PASS_WITH_ISSUES' });
    const md = await server.inject(`/api/runs/${run.id}/report.md`);
    expect(md.headers['content-type']).toMatch(/text\/markdown/);
    expect(md.body).toContain('# BuildFlow execution report');
  });

  it('pause / resume / cancel endpoints follow the state machine', async () => {
    const server = await setup();
    const run = (await server.inject({ method: 'POST', url: '/api/runs', payload: { prompt } })).json<RunDTO>();
    expect((await server.inject({ method: 'POST', url: `/api/runs/${run.id}/pause` })).statusCode).toBe(409);
    await h!.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    await server.inject({ method: 'POST', url: `/api/runs/${run.id}/plan/approve` });
    expect((await server.inject({ method: 'POST', url: `/api/runs/${run.id}/pause` })).json().run.status).toBe('PAUSED');
    expect((await server.inject({ method: 'POST', url: `/api/runs/${run.id}/resume` })).json().run.status).toBe('RUNNING');
    expect((await server.inject({ method: 'POST', url: `/api/runs/${run.id}/cancel` })).json().run.status).toBe('CANCELLED');
    expect((await server.inject({ method: 'POST', url: `/api/runs/${run.id}/cancel` })).statusCode).toBe(409);
  });

  it('answers CORS preflight for the configured origin only', async () => {
    const server = await setup();
    const ok = await server.inject({
      method: 'OPTIONS',
      url: '/api/runs',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
    });
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const evil = await server.inject({ method: 'GET', url: '/api/runs', headers: { origin: 'https://evil.example' } });
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('SSE event stream', () => {
  async function readEvents(url: string, headers: Record<string, string>, until: (events: RunEvent[], raw: string) => boolean) {
    const controller = new AbortController();
    const res = await fetch(url, { headers, signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    const deadline = Date.now() + 5_000;
    const events = () =>
      [...raw.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1]!) as RunEvent);
    while (Date.now() < deadline && !until(events(), raw)) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
    controller.abort();
    return { res, events: events(), raw };
  }

  it('replays history after Last-Event-ID, streams live events and keeps CORS headers', async () => {
    const server = await setup(50);
    await server.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;

    const run = h!.orchestrator.createRun({ prompt, options: options() });
    await h!.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    const history = h!.orchestrator.listEvents(run.id);
    expect(history.length).toBeGreaterThanOrEqual(3);

    // Replay: only events after the given id.
    const replay = await readEvents(
      `${base}/api/runs/${run.id}/events`,
      { 'last-event-id': String(history[0]!.id), origin: 'http://localhost:5173' },
      (events) => events.length >= history.length - 1,
    );
    expect(replay.res.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(replay.res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(replay.events.map((e) => e.id)).toEqual(history.slice(1).map((e) => e.id));

    // Live: approve while connected and observe task events + heartbeats.
    const lastId = history.at(-1)!.id;
    setTimeout(() => h!.orchestrator.approvePlan(run.id), 50);
    const live = await readEvents(
      `${base}/api/runs/${run.id}/events?after=${lastId}`,
      {},
      (events, raw) => events.some((e) => e.type === 'task.attempt_started') && raw.includes(': ping'),
    );
    expect(live.events[0]!.id).toBeGreaterThan(lastId);
    expect(live.events.some((e) => e.type === 'human.action' && e.payload.action === 'approve_plan')).toBe(true);
    expect(live.raw).toContain(': ping');
  });

  it('returns 404 for unknown runs instead of opening a stream', async () => {
    const server = await setup();
    expect((await server.inject('/api/runs/unknown/events')).statusCode).toBe(404);
  });
});
