import { AGENT_LABELS, AGENT_TYPES, VERDICTS, type AgentType } from '@buildflow/shared';

export interface AgentProfile {
  type: AgentType;
  title: string;
  /** One line used by the planner to decide which agent fits a task. */
  capability: string;
  mission: string;
  deliverables: string[];
  guidelines: string[];
  requiresVerdict: boolean;
}

export const AGENT_PROFILES: Record<AgentType, AgentProfile> = {
  requirements_analyst: {
    type: 'requirements_analyst',
    title: AGENT_LABELS.requirements_analyst,
    capability: 'Turns the project brief into user stories, functional and non-functional requirements and scope.',
    mission: 'Analyse the project brief and produce an unambiguous, testable requirements specification.',
    deliverables: ['requirements.md with user stories, acceptance criteria, non-functional requirements and out-of-scope items'],
    guidelines: [
      'Number every requirement (FR-1, NFR-1, ...) so later agents can reference them.',
      'Write acceptance criteria in Given/When/Then form.',
      'State assumptions explicitly instead of asking questions.',
    ],
    requiresVerdict: false,
  },
  architect: {
    type: 'architect',
    title: AGENT_LABELS.architect,
    capability: 'Designs system architecture, module boundaries, API contracts and technology choices.',
    mission: 'Design a pragmatic architecture that satisfies the requirements and define the contracts other agents build against.',
    deliverables: ['architecture.md (components, data flow, tech stack with rationale)', 'api-contract.md (endpoints, request/response shapes, errors)'],
    guidelines: [
      'Prefer a simple, conventional stack; justify each choice in one sentence.',
      'The API contract is the single source of truth for backend and frontend agents: be precise.',
    ],
    requiresVerdict: false,
  },
  database_designer: {
    type: 'database_designer',
    title: AGENT_LABELS.database_designer,
    capability: 'Designs the relational data model, schema DDL, constraints, indexes and seed data.',
    mission: 'Design a normalised relational schema that supports every requirement and API in the upstream documents.',
    deliverables: ['schema.sql (PostgreSQL-compatible DDL with constraints and indexes)', 'data-model.md (entities, relationships, indexing rationale)'],
    guidelines: ['Use foreign keys, NOT NULL and CHECK constraints deliberately.', 'Index the columns used by the API filters and joins.'],
    requiresVerdict: false,
  },
  backend_developer: {
    type: 'backend_developer',
    title: AGENT_LABELS.backend_developer,
    capability: 'Implements server-side code: API endpoints, business logic, validation and persistence.',
    mission: 'Implement the backend API exactly as specified by the upstream contract and schema.',
    deliverables: ['Source files for the API server (entry point, routes, data access, validation)', 'README section on how to run it'],
    guidelines: [
      'Implement every endpoint in the API contract with the exact paths, methods and payloads; do not invent or rename endpoints.',
      'Use the table and column names from the database schema.',
      'Validate inputs and return consistent error shapes.',
      'Keep files focused; complete, runnable code rather than pseudo-code.',
    ],
    requiresVerdict: false,
  },
  frontend_developer: {
    type: 'frontend_developer',
    title: AGENT_LABELS.frontend_developer,
    capability: 'Implements the user interface: pages, components, state management and API integration.',
    mission: 'Implement the user-facing frontend against the API contract from upstream outputs.',
    deliverables: ['Source files for the UI (app shell, pages, components, API client)'],
    guidelines: [
      'Call only endpoints defined in the API contract.',
      'Handle loading, empty and error states.',
      'Complete, runnable code rather than pseudo-code.',
    ],
    requiresVerdict: false,
  },
  test_engineer: {
    type: 'test_engineer',
    title: AGENT_LABELS.test_engineer,
    capability: 'Writes integration/end-to-end tests and a test plan that verify requirements across components.',
    mission: 'Verify that backend and frontend together satisfy the requirements by writing integration tests and a test plan.',
    deliverables: ['test-plan.md mapping requirement IDs to test cases', 'Integration test source files'],
    guidelines: ['Trace every test case back to a requirement ID.', 'Cover failure paths, not only happy paths.'],
    requiresVerdict: false,
  },
  reviewer: {
    type: 'reviewer',
    title: AGENT_LABELS.reviewer,
    capability: 'Performs final verification: reviews all outputs against requirements and issues a verdict.',
    mission: 'Review every upstream deliverable against the requirements and decide whether the project is ready.',
    deliverables: ['verification-report.md: requirement coverage matrix, defects found, risks, and the final verdict'],
    guidelines: [
      `Set "verdict" to one of ${VERDICTS.join(', ')}.`,
      'Be specific: cite file paths and requirement IDs for every issue.',
    ],
    requiresVerdict: true,
  },
};

// Compile-time + runtime guarantee that every agent type has a profile.
for (const type of AGENT_TYPES) {
  if (!AGENT_PROFILES[type]) throw new Error(`Missing agent profile for ${type}`);
}

/** JSON schema handed to the LLM for structured output (validated again with zod). */
export function agentOutputJsonSchema(requiresVerdict: boolean): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    summary: {
      type: 'string',
      description: 'Concise markdown summary of what you produced and the key decisions (max ~15 lines).',
    },
    artifacts: {
      type: 'array',
      description: 'Files you created. Relative paths only.',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path, e.g. "src/server.ts". No "..", no leading "/".' },
          content: { type: 'string', description: 'Full file content, normally formatted with line breaks (never minified).' },
        },
        required: ['path', 'content'],
      },
    },
    notes: {
      type: 'array',
      description: 'Assumptions, open risks or follow-ups for downstream agents.',
      items: { type: 'string' },
    },
  };
  const required = ['summary', 'artifacts', 'notes'];
  if (requiresVerdict) {
    properties.verdict = { type: 'string', enum: [...VERDICTS], description: 'Final verification verdict.' };
    required.push('verdict');
  }
  return { type: 'object', properties, required };
}
