import type { AgentOutput, AgentType, Artifact } from '@buildflow/shared';
import { AgentError, sleep } from '../../engine/retry';
import { buildTemplatePlan } from '../planner';
import type { AgentContext, AgentExecution, AgentRunner, PlanInput, PlanResult, Planner } from '../types';

export interface MockSettings {
  latencyMinMs: number;
  latencyMaxMs: number;
  /** Probability of a transient failure per attempt in the "flaky" scenario. */
  flakyFailureRate: number;
}

/** FNV-1a string hash -> 32-bit seed. */
function hash(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic pseudo-random number in [0, 1) for a given key (mulberry32 step). */
export function seededRandom(key: string): number {
  let t = (hash(key) + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function latency(settings: MockSettings, key: string): number {
  const span = Math.max(0, settings.latencyMaxMs - settings.latencyMinMs);
  return Math.round(settings.latencyMinMs + seededRandom(`latency:${key}`) * span);
}

function projectTitle(prompt: string): string {
  const cleaned = prompt.replace(/^(please\s+)?(build|create|make|develop|design)\s+(me\s+)?(an?\s+|the\s+)?/i, '').trim();
  const firstClause = cleaned.split(/[.,;:\n]/)[0] ?? cleaned;
  const title = firstClause.length > 60 ? `${firstClause.slice(0, 57)}...` : firstClause;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

/** Canned but context-aware deliverables per agent role. */
function mockArtifacts(type: AgentType, title: string, ctx: AgentContext): { summary: string; artifacts: Artifact[] } {
  const upstreamList = ctx.upstream.map((u) => `${u.key}${u.status === 'SKIPPED' ? ' (skipped)' : ''}`).join(', ') || 'none';
  switch (type) {
    case 'requirements_analyst':
      return {
        summary: `Captured 6 functional and 3 non-functional requirements for **${title}**, with acceptance criteria.`,
        artifacts: [
          {
            path: 'requirements.md',
            content: `# Requirements — ${title}\n\n## Functional\n- FR-1 Users can sign up and log in.\n- FR-2 Users can create, edit and delete records.\n- FR-3 Users can list records with filters and pagination.\n- FR-4 Users can see a dashboard with totals.\n- FR-5 Admins can manage users.\n- FR-6 Users can export data as CSV.\n\n## Non-functional\n- NFR-1 p95 API latency < 300 ms.\n- NFR-2 All endpoints require authentication except login/signup.\n- NFR-3 WCAG AA accessible UI.\n\n## Acceptance criteria (sample)\n- Given a logged-in user, when they create a record, then it appears in their list.\n`,
          },
        ],
      };
    case 'architect':
      return {
        summary: `Proposed a React + Node/Express + PostgreSQL architecture and a REST contract with 8 endpoints. Built on: ${upstreamList}.`,
        artifacts: [
          {
            path: 'architecture.md',
            content: `# Architecture — ${title}\n\n- Frontend: React SPA (Vite)\n- Backend: Node.js + Express, JWT auth\n- Database: PostgreSQL\n\nData flow: SPA -> REST API -> service layer -> repository -> PostgreSQL.\n`,
          },
          {
            path: 'api-contract.md',
            content: `# API contract\n\n| Method | Path | Description |\n|---|---|---|\n| POST | /auth/signup | Create account |\n| POST | /auth/login | Issue JWT |\n| GET | /records | List (filters, pagination) |\n| POST | /records | Create |\n| PUT | /records/:id | Update |\n| DELETE | /records/:id | Delete |\n| GET | /dashboard | Aggregates |\n| GET | /export.csv | CSV export |\n\nErrors: \`{ "error": { "code": string, "message": string } }\`\n`,
          },
        ],
      };
    case 'database_designer':
      return {
        summary: 'Designed a normalised schema with users, records and categories, including FK constraints and indexes for list filters.',
        artifacts: [
          {
            path: 'schema.sql',
            content: `CREATE TABLE users (\n  id SERIAL PRIMARY KEY,\n  email TEXT NOT NULL UNIQUE,\n  password_hash TEXT NOT NULL,\n  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),\n  created_at TIMESTAMPTZ NOT NULL DEFAULT now()\n);\n\nCREATE TABLE categories (\n  id SERIAL PRIMARY KEY,\n  name TEXT NOT NULL UNIQUE\n);\n\nCREATE TABLE records (\n  id SERIAL PRIMARY KEY,\n  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  category_id INT REFERENCES categories(id),\n  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),\n  note TEXT,\n  occurred_on DATE NOT NULL,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT now()\n);\nCREATE INDEX idx_records_user_date ON records(user_id, occurred_on DESC);\n`,
          },
        ],
      };
    case 'backend_developer':
      return {
        summary: 'Implemented the Express API (auth, records CRUD, dashboard, CSV export) following the API contract and schema.',
        artifacts: [
          {
            path: 'src/server.ts',
            content: `import express from 'express';\nimport { recordsRouter } from './routes/records';\n\nconst app = express();\napp.use(express.json());\napp.use('/records', recordsRouter);\napp.get('/health', (_req, res) => res.json({ ok: true }));\napp.listen(process.env.PORT ?? 3000);\n`,
          },
          {
            path: 'src/routes/records.ts',
            content: `import { Router } from 'express';\n\nexport const recordsRouter = Router();\n\nrecordsRouter.get('/', async (_req, res) => {\n  res.json({ items: [], page: 1 });\n});\n\nrecordsRouter.post('/', async (req, res) => {\n  if (typeof req.body?.amount !== 'number') {\n    return res.status(400).json({ error: { code: 'VALIDATION', message: 'amount must be a number' } });\n  }\n  res.status(201).json({ id: 1, ...req.body });\n});\n`,
          },
        ],
      };
    case 'frontend_developer':
      return {
        summary: 'Built the React SPA shell with list, create form and dashboard pages wired to the API client.',
        artifacts: [
          {
            path: 'src/App.tsx',
            content: `import { useEffect, useState } from 'react';\nimport { api } from './api';\n\nexport function App() {\n  const [items, setItems] = useState<unknown[]>([]);\n  const [error, setError] = useState<string | null>(null);\n  useEffect(() => { api.list().then(setItems).catch((e) => setError(String(e))); }, []);\n  if (error) return <p role="alert">{error}</p>;\n  return <main><h1>${title.replace(/[`$\\]/g, '')}</h1><p>{items.length} records</p></main>;\n}\n`,
          },
          {
            path: 'src/api.ts',
            content: `const BASE = import.meta.env.VITE_API_URL ?? '';\n\nexport const api = {\n  async list() {\n    const res = await fetch(\`\${BASE}/records\`);\n    if (!res.ok) throw new Error(\`HTTP \${res.status}\`);\n    return (await res.json()).items as unknown[];\n  },\n};\n`,
          },
        ],
      };
    case 'test_engineer':
      return {
        summary: `Wrote a requirement-traced test plan (9 cases) and integration tests across: ${upstreamList}.`,
        artifacts: [
          {
            path: 'test-plan.md',
            content: `# Test plan\n\n| Case | Requirement | Type |\n|---|---|---|\n| TC-1 signup/login | FR-1 | integration |\n| TC-2 create record | FR-2 | integration |\n| TC-3 list + filter | FR-3 | integration |\n| TC-4 dashboard totals | FR-4 | integration |\n| TC-5 unauthenticated access rejected | NFR-2 | negative |\n`,
          },
          {
            path: 'tests/records.int.test.ts',
            content: `import { describe, it, expect } from 'vitest';\n\ndescribe('records API', () => {\n  it('rejects invalid amount (FR-2)', async () => {\n    const res = await fetch('http://localhost:3000/records', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });\n    expect(res.status).toBe(400);\n  });\n});\n`,
          },
        ],
      };
    case 'reviewer':
      return {
        summary: `Reviewed all deliverables (${upstreamList}). Requirements are covered; 2 minor issues noted (pagination params undocumented, CSV export untested).`,
        artifacts: [
          {
            path: 'verification-report.md',
            content: `# Verification report — ${title}\n\n| Requirement | Covered by | Status |\n|---|---|---|\n| FR-1..FR-6 | backend + frontend | ✅ |\n| NFR-2 | auth middleware | ✅ |\n\n## Issues\n1. Pagination query params missing from api-contract.md (minor)\n2. CSV export has no integration test (minor)\n\n**Verdict:** PASS_WITH_ISSUES\n`,
          },
        ],
      };
  }
}

/** Deterministic planner for mock mode (template plan after a short "thinking" delay). */
export class MockPlanner implements Planner {
  constructor(private readonly settings: MockSettings) {}

  async plan(input: PlanInput): Promise<PlanResult> {
    await sleep(latency(this.settings, `plan:${input.runId}`), input.signal);
    return { plan: buildTemplatePlan(input.prompt), source: 'mock', warnings: [] };
  }
}

/**
 * Simulated agents. Failure injection is deterministic per (run, task, invocation) so demos
 * and tests are reproducible:
 *  - happy:        never fails
 *  - flaky:        transient failures that always recover within the retry budget
 *  - hard_failure: backend_developer fails until retries are exhausted -> needs a human retry
 */
export class MockAgentRunner implements AgentRunner {
  constructor(private readonly settings: MockSettings) {}

  async execute(ctx: AgentContext): Promise<AgentExecution> {
    const key = `${ctx.runId}:${ctx.task.key}:${ctx.invocation}`;
    await sleep(latency(this.settings, key), ctx.signal);

    const scenario = ctx.options.mockScenario;
    if (scenario === 'flaky' && ctx.attempt < ctx.maxAttempts && seededRandom(`fail:${key}`) < this.settings.flakyFailureRate) {
      throw new AgentError('UPSTREAM_UNAVAILABLE', 'Simulated transient failure: model endpoint returned 503', true);
    }
    if (scenario === 'hard_failure' && ctx.task.agentType === 'backend_developer' && ctx.invocation <= ctx.maxAttempts) {
      throw new AgentError('SIMULATED_FAILURE', 'Simulated failure: generated backend code failed to compile (tsc exit code 2)', true);
    }

    const title = projectTitle(ctx.projectPrompt);
    const { summary, artifacts } = mockArtifacts(ctx.task.agentType, title, ctx);
    const revision = ctx.feedback ? `\n\nRevised to address reviewer feedback: "${ctx.feedback.slice(0, 200)}"` : '';
    const output: AgentOutput = {
      summary: `${summary}${revision}`,
      artifacts,
      notes: ctx.feedback ? ['Revision produced in response to human feedback.'] : [],
      ...(ctx.task.agentType === 'reviewer' ? { verdict: 'PASS_WITH_ISSUES' as const } : {}),
    };
    const inputTokens = 400 + ctx.upstream.length * 900;
    return { output, usage: { inputTokens, outputTokens: 350 + artifacts.length * 250 } };
  }
}
