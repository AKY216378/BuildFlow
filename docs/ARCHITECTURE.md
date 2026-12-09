# BuildFlow — Architecture

This document explains how the orchestrator works and why it is built this way. File references are relative to `apps/server/src` unless stated otherwise.

## 1. Components

```mermaid
flowchart LR
  subgraph Browser
    UI[React dashboard<br/>apps/web]
  end
  subgraph Server["Node process (apps/server)"]
    API[Fastify REST + SSE<br/>api/server.ts]
    ORC[Orchestrator<br/>engine/orchestrator.ts]
    BUS[EventBus<br/>engine/eventBus.ts]
    PLN[Planner<br/>agents/planner.ts]
    RUN[Agent runners<br/>agents/llmAgent.ts · providers/mock.ts]
    LLM[GeminiClient + TokenBucket<br/>providers/gemini.ts]
    WS[Workspace<br/>workspace/workspace.ts]
    DB[(SQLite<br/>db/store.ts)]
  end
  Gemini[(Gemini API)]

  UI -- REST commands --> API
  API -- SSE events --> UI
  API --> ORC
  ORC --> PLN & RUN
  PLN & RUN --> LLM --> Gemini
  ORC --> WS
  ORC -- transactions --> DB
  ORC -- publish after commit --> BUS --> API
```

| Layer | Responsibility |
|---|---|
| `packages/shared` | Zod schemas (plans, agent output, run options), DTOs, event types, **pure DAG algorithms** shared by the server and the UI |
| `db/` | Versioned migrations; a synchronous `Store` (better-sqlite3) for runs, tasks, attempts and the append-only event log |
| `engine/` | State machines, scheduler, retry policy, context building and the orchestrator itself |
| `agents/` | Agent/planner interfaces, role profiles, the Gemini provider, deterministic mock agents |
| `workspace/` | Per-run file system sandbox for generated artifacts |
| `report/` | Execution report builder (critical path, concurrency, speedup) and Markdown rendering |
| `api/` | HTTP/SSE adapter and error mapping (400 / 404 / 409) |

## 2. Lifecycle state machines

All status changes go through `assertRunTransition` / `assertTaskTransition` (`engine/stateMachine.ts`). An illegal transition throws `IllegalTransitionError`, which the API returns as `409 Conflict`. The tables are tested exhaustively, covering every (from, to) pair.

### Run

```mermaid
stateDiagram-v2
  [*] --> PLANNING
  PLANNING --> AWAITING_PLAN_APPROVAL: plan generated
  PLANNING --> FAILED: planner crashed
  AWAITING_PLAN_APPROVAL --> PLANNING: regenerate
  AWAITING_PLAN_APPROVAL --> RUNNING: human approves
  RUNNING --> PAUSED: pause
  PAUSED --> RUNNING: resume
  RUNNING --> NEEDS_ATTENTION: blocked on a human
  NEEDS_ATTENTION --> RUNNING: human acts
  RUNNING --> COMPLETED: all tasks succeeded/skipped
  PLANNING --> CANCELLED
  AWAITING_PLAN_APPROVAL --> CANCELLED
  RUNNING --> CANCELLED
  PAUSED --> CANCELLED
  NEEDS_ATTENTION --> CANCELLED
```

### Task

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> RUNNING: dependencies satisfied & slot free
  RUNNING --> SUCCEEDED
  RUNNING --> AWAITING_APPROVAL: gated task finished
  RUNNING --> RETRY_WAIT: retryable error, budget left
  RETRY_WAIT --> PENDING: backoff elapsed
  RUNNING --> FAILED: non-retryable or budget exhausted
  RUNNING --> PENDING: interrupted by a crash (recovery)
  AWAITING_APPROVAL --> SUCCEEDED: approve / human edits output
  AWAITING_APPROVAL --> PENDING: reject with feedback (revision)
  FAILED --> PENDING: manual retry
  FAILED --> SKIPPED: skip
  FAILED --> SUCCEEDED: human supplies output
  PENDING --> SKIPPED: skip
  PENDING --> CANCELLED
  RUNNING --> CANCELLED
  RETRY_WAIT --> CANCELLED
  AWAITING_APPROVAL --> CANCELLED
  FAILED --> CANCELLED
```

`SUCCEEDED` and `SKIPPED` both satisfy a dependency. A skipped dependency is reported to downstream agents as "skipped by a human", so they can make assumptions instead of reading missing data.

## 3. Scheduling

`Orchestrator.tick(runId)` is one scheduling pass:

1. If every task is `SUCCEEDED` or `SKIPPED`, the run completes and the report is built and stored.
2. **Ready set** (`computeReadyKeys`, shared): the `PENDING` tasks whose dependencies are all satisfied, in plan order (plan order is the priority).
3. Launch as many ready tasks as there are free slots (`maxConcurrency` minus the number running).
4. If nothing is running, nothing was launched and no task is waiting on backoff, the run cannot progress without a person. It moves to `NEEDS_ATTENTION`, and the event lists the blockers (`FAILED` / `AWAITING_APPROVAL` tasks).

Ticks are **event-driven and coalesced**. Anything that can change readiness calls `scheduleTick`: an attempt settling, a backoff timer firing, a human command, or a resume. That function queues at most one `setImmediate` per run, so a burst of triggers produces one pass and the scheduler never re-enters itself.

Independent branches keep running when a task fails. Only that task's descendants wait. For example, in the default plan a failing `backend_development` does not stop `frontend_development`.

### Concurrency model and race freedom

- Node runs the engine on a single thread, and better-sqlite3 is **synchronous**. Every state change happens inside `commit(fn)`, which is one SQLite transaction. No other engine code can interleave inside a transition, so commands, timers and agent completions are serialised without locks.
- Agent execution is the only asynchronous part. When it settles, the result is applied **only if the task is still `RUNNING` with the same attempt number** (`onAttemptSucceeded` / `onAttemptFailed`). Results from cancelled, superseded or pre-crash attempts are discarded.
- Events are appended inside the transaction and **published only after commit**, so subscribers never see state that was rolled back.

## 4. Retries, timeouts and errors

- Errors are classified in `engine/retry.ts` (`classifyError`):

  | Class | Errors |
  |---|---|
  | Retryable | 429 rate limit, 5xx, timeouts, network errors, output that is not JSON or fails the schema, invalid artifact paths |
  | Not retryable | auth (401/403), unknown model (404), bad request (400), `limit: 0` (model not on the free tier), exhausted daily quota, cancellation |

- Backoff is **exponential with full jitter**: `delay = random() × min(cap, base × 2^(n-1))`. Jitter keeps parallel tasks that hit the same rate-limited API from retrying in lockstep. When Gemini sends a `retryDelay` hint, the delay becomes `max(backoff, hint)`.
- Each attempt is bounded by `TASK_TIMEOUT_MS`. `AbortSignal.any([cancel, timeout])` is passed to the agent, and the attempt is also raced against that signal (`raceWithSignal`), so even an agent that ignores the signal cannot hang a task.
- A `RETRY_WAIT` task holds a timer. When it fires, the task returns to `PENDING`, and the scheduler only picks it up if the run is `RUNNING`. Retries therefore respect pause.
- Every attempt is recorded in `task_attempts` with its status, error, duration and token usage.

## 5. Checkpointing and crash recovery

- **The SQLite database is the checkpoint.** Every transition is written in a transaction before anything else observes it, using WAL mode with `synchronous=NORMAL`, which is durable across process crashes.
- On startup, `Orchestrator.recover()`:
  - restarts planning for `PLANNING` runs;
  - for `RUNNING`, `PAUSED` and `NEEDS_ATTENTION` runs, closes attempts still marked `RUNNING` as **`INTERRUPTED`** and re-queues their tasks as `PENDING`. The interrupted attempt counts against the budget, but a task always gets at least one more attempt, which protects against poison-pill loops while staying fair;
  - re-arms `RETRY_WAIT` timers for the time remaining until `nextRetryAt`;
  - emits `run.recovered` and resumes scheduling for `RUNNING` runs.
- **Execution semantics are at-least-once per task.** Writes are idempotent: each task owns `workspace/<runId>/<taskKey>/`, and a re-execution replaces the whole directory. A crash between writing files and committing the status can therefore at worst re-run that one task.
- The same path handles `SIGTERM` on deploys. `shutdown()` stops in-memory work without writing anything, and the next process resumes, provided `DATA_DIR` is on persistent storage. On hosts with an ephemeral filesystem, such as Render's free tier, a restart starts from an empty database.
- This is verified by integration tests (`__tests__/orchestrator.test.ts › checkpointing and crash recovery`) and by a manual hard-`kill` of the production server mid-run.

## 6. Planner pipeline

```mermaid
flowchart LR
  P[Prompt] --> L1[LLM: structured JSON plan]
  L1 --> V1{zod schema + DAG checks}
  V1 -- valid --> OK[plan · source=llm]
  V1 -- invalid --> L2[LLM: repair with validator errors]
  L2 --> V2{validate}
  V2 -- valid --> OK2[plan · source=llm_repaired]
  V2 -- invalid --> FB[template plan · source=fallback + warnings]
  L1 -. API down / fatal .-> FB
```

- Validation (`validatePlan`) checks:
  - the schema: 1–12 tasks, snake_case keys, known agent types;
  - unique keys;
  - that every dependency exists;
  - no self-dependencies;
  - **no cycles**, using Kahn's algorithm with the cycle path reported by DFS, e.g. `a -> b -> a`.
- Policy: reviewer tasks generated by the LLM are always human approval gates.
- The plan is shown to the user. **Nothing executes until they approve it.** Human edits are re-validated on the server, and the UI validates the DAG live as you edit.

## 7. Agents and communication

- One generic `LlmAgentRunner` is specialised by role profiles (`agents/profiles.ts`). There are seven roles: requirements analyst, architect, database designer, backend developer, frontend developer, test engineer and reviewer. Adding a role means adding a profile, not a class.
- Agents communicate through a **blackboard** owned by the orchestrator (`engine/contextBuilder.ts`). A task receives:
  - the project brief and plan summary;
  - the summary, notes and file contents of **every task it depends on, directly or transitively**, nearest first, within a 60k-character budget (12k per file). Transitive context matters: the backend depends on the database design, which depends on the architecture. With direct inputs only, a real Gemini run showed the backend never saw the API contract and invented its own routes, while the frontend (a direct child of the architecture) followed it. The reviewer agent flagged the mismatch;
  - a manifest of all other files in the run (e.g. outputs of parallel siblings);
  - human feedback plus its own previous output when revising after a rejection;
  - the previous attempt's error, when retrying.
- Output is structured JSON (`summary`, `artifacts[]`, `notes[]`, and `verdict` for the reviewer). It is requested through Gemini's `responseJsonSchema` and validated again with zod.
- **Rate limiting:** a FIFO token bucket (`GEMINI_RPM`) shared by all agents and runs turns would-be 429 errors into short waits.
- **Mock mode** is deterministic. Seeded latency and failure injection make the demos and tests reproducible. The scenarios are:

  | Scenario | Behaviour |
  |---|---|
  | `happy` | no failures |
  | `flaky` | transient failures, always recovered within the retry budget |
  | `hard_failure` | the backend agent fails until a human retries it |

## 8. Human-in-the-loop

| Gate / action | Where | Effect |
|---|---|---|
| Plan approval | run `AWAITING_PLAN_APPROVAL` | edit names, descriptions, agents, dependencies and gates; regenerate; approve |
| Approval gate | task `AWAITING_APPROVAL` | approve → `SUCCEEDED`; reject + feedback → re-run with the feedback (up to `MAX_REVISIONS`) |
| Failure handling | task `FAILED` | retry (fresh attempt budget), skip, or supply the output manually |
| Run control | run | pause (in-flight attempts finish, nothing new starts), resume, cancel (in-flight agents are aborted) |

Every human action is persisted as a `human.action` event and listed in the report.

## 9. Live updates

- `GET /api/runs/:id/events` is a Server-Sent Events stream. It first replays persisted events after `Last-Event-ID` (or `?after=`), then streams live ones.
- The replay and the subscription happen synchronously, so no event can fall between them. Ids are de-duplicated anyway.
- A 15-second heartbeat keeps proxies from closing idle streams.
- The browser's `EventSource` reconnects automatically and resumes from the last id. The UI re-fetches the run snapshot (debounced) on every event.
- SSE was chosen over WebSockets because traffic is server → client only, it works through ordinary HTTP proxies, and resuming is built into the protocol.

## 10. Execution report

`report/report.ts`, computed from tasks, attempts and events:

| Metric | How it is computed |
|---|---|
| Critical path | Longest path weighted by each task's active time (DP over the topological order). This is the lower bound on runtime with unlimited parallelism. |
| Peak concurrency | Sweep line over attempt intervals. Back-to-back attempts do not count as overlapping. |
| Busy time and parallel speedup | Busy time is the union of attempt intervals; speedup = sum of task time ÷ busy time. Time spent waiting for humans is excluded. |
| Totals | Attempts, automatic retries, failures recovered, tokens and artifacts. |
| Other | Human interventions and the reviewer's verdict. |

The report is stored when a run ends (completed or cancelled) and is also available as a live snapshot and as downloadable Markdown.

## 11. Security notes

- **Workspace sandbox.** Agent-supplied paths are normalised. Absolute paths, drive letters, `..`, reserved Windows device names and control characters are rejected. The resolved path must also stay inside the task directory. Writes are size-limited: 20 files and 1 MB per task.
- **Strict input validation.** Every request body is parsed with zod; ids are checked with regexes before touching the file system.
- **Safe artifact serving.** Artifacts are served as `text/plain` with `nosniff`, so generated HTML/JS is never executed in the dashboard's origin.
- **CORS allow-list.** Allowed origins come from `CORS_ORIGIN`.
- **Prompt injection.** Model output is treated as data and validated against a schema. The engine never executes generated code.

## 12. Scaling beyond one process

The MVP deliberately runs one orchestrator process with SQLite. These are the next steps, and the current code already isolates each one behind an interface:

| Concern | Today | Next step |
|---|---|---|
| Storage | SQLite (`Store`) | Postgres with the same repository surface; `SELECT … FOR UPDATE SKIP LOCKED` for claiming work |
| Workers | In-process async tasks | Separate worker pool pulling ready tasks from a queue, with **leases and heartbeats** instead of process-local recovery |
| Events | In-process `EventBus` | Postgres `LISTEN/NOTIFY` or Redis streams fanned out to SSE nodes |
| Artifacts | Local disk | Object storage (S3/GCS) with the same `Workspace` API |
| LLM limits | One token bucket per process | Distributed rate limiter (e.g. Redis) shared by all workers |
