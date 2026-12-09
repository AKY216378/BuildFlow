# BuildFlow — AI Agent Workflow Orchestrator

You describe a software project, for example *"Build an expense management application"*. BuildFlow then:

- breaks it into a **DAG of tasks** and assigns each task to a **specialised AI agent** (requirements, architecture, database, backend, frontend, testing, review);
- runs **independent tasks in parallel** and **retries failures** with exponential backoff;
- **checkpoints every step** so it can recover from crashes;
- stops for **human approval and intervention**;
- produces a final **execution report**.

![Run needing attention: a task failed, independent branches finished, the human can retry / skip / supply output](docs/screenshots/needs-attention.png)

| Plan review (human approves the DAG before anything runs) | Execution report |
|---|---|
| ![Plan review](docs/screenshots/plan-review.png) | ![Report](docs/screenshots/report.png) |

## How the assignment requirements map to the code

| Requirement | Implementation |
|---|---|
| Break a task into smaller tasks | A **Planner agent** generates a JSON DAG. It is validated (zod schema, then DAG checks). If invalid, the planner gets one self-repair attempt; if that also fails, a deterministic template is used. See `agents/planner.ts`. |
| Specialised agents | 7 role profiles behind one generic LLM agent (`agents/profiles.ts`, `agents/llmAgent.ts`); Gemini provider plus deterministic mock agents |
| Track dependencies (DAG) | Kahn's topological sort, cycle detection that reports the cycle path, and ready-set computation, all pure functions shared by server and UI (`packages/shared/src/dag.ts`) |
| Parallel execution | Event-driven scheduler that runs ready tasks concurrently up to `maxConcurrency` (`engine/orchestrator.ts`) |
| Retries | Error classification and **exponential backoff with full jitter**, honouring server `retryDelay` hints; per-attempt timeouts (`engine/retry.ts`) |
| Execution state | Explicit run and task **state machines** (`engine/stateMachine.ts`); every transition is one SQLite transaction |
| Checkpointing | SQLite is the checkpoint. After a crash or restart, interrupted attempts are re-queued and backoff timers re-armed (`Orchestrator.recover`) |
| Human intervention | Plan review/edit/approval, approval gates (approve or reject with feedback), and manual retry, skip or output on failed tasks; pause, resume, cancel |
| Agent communication | Blackboard pattern: each agent receives the summaries and files of all its direct and transitive upstream tasks, nearest first, within a context budget (`engine/contextBuilder.ts`) |
| Final report | Critical path, peak concurrency, parallel speedup, attempts and retries, tokens, human interventions and verdict, as JSON or Markdown (`report/report.ts`) |

The design is explained in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**, including the state diagrams, the scheduling and race-freedom argument, recovery semantics, and the path to scaling out.

## Quick start

Requirements: **Node.js ≥ 20.12** and npm. No database server is needed; SQLite is embedded.

```bash
npm install
npm run dev
```

This starts the API on http://localhost:8787 and the dashboard on **http://localhost:5173**.

### A 3-minute demo with mock agents (no API key needed)

1. On the home page, choose a project brief and set **Scenario → Hard failure**, then click **Plan project**.
2. **Review the plan.** You can toggle an approval gate, edit a description or change dependencies; the DAG re-validates live. Then click **Approve & run**.
3. Watch the parallel tracks: database → backend and frontend run concurrently after architecture.
4. The backend agent fails 3 times. Each automatic retry is visible with its backoff delay. Meanwhile the independent frontend branch keeps going. The run then turns **Needs attention**; click **Retry** in the task panel.
5. The **Final Verification** task is an approval gate. Use **Reject with feedback**; the agent re-runs and receives your feedback and its previous output. Then **Approve**.
6. Open the **Report** tab for the critical path, speedup, retries and human interventions. **Download Markdown** saves the report.

Other scenarios:

| Scenario | What happens |
|---|---|
| Happy path | Every agent succeeds |
| Flaky | Transient 503s are recovered automatically by retries |

To see crash recovery, stop the server mid-run (Ctrl+C) and start it again. The run continues from its checkpoint.

### Real AI agents (Gemini)

1. Create a free API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Copy the env file and set the key:
   ```bash
   cp apps/server/.env.example apps/server/.env
   # set GEMINI_API_KEY=...  and GEMINI_MODEL to a model your key has free-tier quota for
   ```
3. Restart `npm run dev` and pick **Gemini** in the "Agents" selector.

Free-tier quotas are small. A run makes about 8 LLM calls (planner plus 7 agents), and calls are throttled by `GEMINI_RPM`, so a run takes a few minutes. These errors are reported clearly as non-retryable failures that you can retry, skip or replace with manual output:
- `QUOTA_UNAVAILABLE`: the model has no free-tier quota for this key;
- `DAILY_QUOTA_EXHAUSTED`: the key's daily quota is used up.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API (tsx watch) and dashboard (Vite) together |
| `npm test` | Server test suite (Vitest): 99 tests, including crash recovery and SSE |
| `npm run typecheck` | Strict TypeScript across shared, server and web |
| `npm run build` | Bundles the server (`apps/server/dist`) and builds the web app (`apps/web/dist`) |
| `npm start` | Runs the built server |

## Testing

The test suite lives in `apps/server/src/__tests__`.

**Unit tests**
- DAG algorithms (validation, cycle path, Kahn ordering, ready set, critical path);
- every legal and illegal state transition;
- backoff bounds and error classification;
- the token-bucket rate limiter, using fake timers;
- workspace path-traversal guards;
- planner validate → repair → fallback, using a fake LLM;
- Gemini error mapping;
- report metrics.

**Orchestrator integration tests** (real SQLite, scripted agents)
- dependency ordering, the parallelism limit, and blackboard context;
- retry then success, non-retryable errors, timeouts of hung agents, invalid output;
- `NEEDS_ATTENTION` while independent branches continue;
- manual retry, skip and edit-output;
- approval gates with feedback and the revision limit;
- pause/resume, and cancel aborting in-flight agents;
- **crash recovery**: a simulated process death mid-run, then a new orchestrator on the same DB finishes without redoing completed work;
- retry timers re-armed after a restart.

**API tests**
- status codes (400/404/409), the full run flow, and the CORS allow-list;
- **SSE replay** after `Last-Event-ID`, live streaming and heartbeats, over a real socket.

## API

| Method & path | Purpose |
|---|---|
| `GET /api/health`, `GET /api/config` | Liveness; available agent modes and limits |
| `POST /api/runs` · `GET /api/runs` · `GET /api/runs/:id` | Create, list, and fetch a run (run, tasks and attempts) |
| `PUT /api/runs/:id/plan` · `POST …/plan/approve` · `POST …/plan/regenerate` | Plan review |
| `POST /api/runs/:id/pause` · `…/resume` · `…/cancel` | Run control |
| `POST /api/runs/:id/tasks/:key/approve` · `…/reject` `{feedback}` · `…/retry` · `…/skip` | Task interventions |
| `PUT /api/runs/:id/tasks/:key/output` `{summary, artifacts?}` | Human-supplied output |
| `GET /api/runs/:id/events` | SSE stream (supports `Last-Event-ID` / `?after=`) |
| `GET /api/runs/:id/artifacts[/<path>]` | List or read generated files |
| `GET /api/runs/:id/report` · `…/report.md` | Execution report (JSON or Markdown) |

Errors use one shape: `{ "error": { "code", "message", "details?" } }`. Illegal state transitions return `409`.

## Project structure

```
packages/shared   zod schemas, DTOs, events, DAG algorithms (used by server and web)
apps/server       Fastify API + orchestrator engine
  src/engine        orchestrator, state machines, retry policy, context builder, event bus
  src/agents        planner, role profiles, LLM agent, Gemini + mock providers, rate limiter
  src/db            SQLite migrations and store
  src/workspace     sandboxed artifact storage
  src/report        execution report
  src/api           REST + SSE
apps/web          React dashboard (Vite)
docs/             architecture notes and screenshots
```

## Deployment (Vercel + Render)

The orchestrator is a **long-running process**: it holds timers and in-flight agent calls, keeps an embedded database and streams SSE. It therefore runs on a normal Node host. The static dashboard runs on Vercel.

Deploy the backend first, because the frontend needs its URL.

**1. Backend on Render**
1. In Render, choose **New → Blueprint** and select this repo. Render reads `render.yaml`, which sets the build and start commands, Node 20 and the `/api/health` check.
2. When prompted, fill in:
   - `CORS_ORIGIN`: leave a placeholder (e.g. `https://example.com`) until you know the Vercel URL;
   - `GEMINI_API_KEY`: optional; see the note below.
3. Wait for the deploy, then open `https://<service>.onrender.com/api/health`. It should return `{"ok":true}`.

**2. Frontend on Vercel**
1. In Vercel, choose **Add New → Project**, import the repo and set **Root Directory** to `apps/web`. Keep "Include files outside the root directory in the Build Step" enabled (the default). `apps/web/vercel.json` installs only the web workspace from the repo root, builds to `apps/web/dist` and sets the SPA rewrites.
2. Add the environment variable `VITE_API_URL=https://<service>.onrender.com`, with no trailing slash, then deploy.

**3. Connect them**
1. In Render, set `CORS_ORIGIN` to your Vercel URL, e.g. `https://buildflow.vercel.app`. Comma-separate several URLs if you also want preview deployments.
2. Save; Render restarts the service with the new value.

**Things to know about the free tiers**
- **Ephemeral storage.** Render free instances wipe the SQLite database and generated files whenever the service restarts, redeploys or spins down after about 15 idle minutes. For durable runs, and crash recovery across restarts, use a paid instance with a persistent disk mounted at `/var/data` and set `DATA_DIR=/var/data`.
- **Cold starts.** The first request after a spin-down takes up to about a minute.
- **No authentication.** If you set `GEMINI_API_KEY` on a public deployment, anyone with the URL can spend your Gemini quota. Mock mode works without a key and is enough for a demo.

## Design decisions and trade-offs

- **SQLite and a synchronous driver.** Each state transition is an atomic transaction, and single-threaded execution removes race conditions without locks. The cost is a single process. Section 12 of `docs/ARCHITECTURE.md` describes moving to Postgres with leased workers.
- **At-least-once task execution with idempotent outputs.** Each task owns a directory that is replaced on re-execution, which is simpler and more robust than exactly-once.
- **One generic agent with role profiles** instead of one class per role. Roles differ in prompts and contracts, not in control flow.
- **SSE instead of WebSockets.** Updates only flow server → client, and SSE includes resumable replay.
- **Hand-rolled DAG layout** (layered by longest path) instead of a graph library: no extra dependencies, and the same `computeRanks` is reused from the shared package.
- **Mock agents are first-class.** They make the orchestration behaviour demonstrable and testable without an API key, cost or network flakiness.

## Limitations and future work

- Generated code is stored, not executed. Running the test agent's tests in a sandbox (container or Firecracker) would close the loop.
- Single orchestrator process; see the scaling notes.
- No authentication or multi-tenancy; this is a single-user demo.
- Plans cannot be changed after approval. Dynamic re-planning, such as inserting a fix-up task after a failed review, is a natural extension.

## Troubleshooting

- **The project sits in a OneDrive or Dropbox folder.** Sync clients can lock SQLite files. Set `DATA_DIR` in `apps/server/.env` to a folder outside the synced directory.
- **`better-sqlite3` tries to compile with node-gyp on Windows.** The version is pinned to one that ships prebuilt binaries for Node 20; use Node 20.12 or newer.
