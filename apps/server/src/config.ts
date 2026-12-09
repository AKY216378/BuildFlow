import path from 'node:path';
import { z } from 'zod';
import { AGENT_MODES } from '@buildflow/shared';

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8787),
  HOST: z.string().default('0.0.0.0'),
  DATA_DIR: z.string().default('./data'),
  /** Comma-separated list of allowed browser origins, or "*". */
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  GEMINI_API_KEY: optionalString,
  GEMINI_MODEL: z.string().default('gemini-3.1-flash-lite'),
  GEMINI_RPM: z.coerce.number().positive().default(8),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  DEFAULT_AGENT_MODE: z.enum(AGENT_MODES).default('mock'),
  TASK_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  RETRY_BASE_MS: z.coerce.number().int().nonnegative().default(2_000),
  RETRY_CAP_MS: z.coerce.number().int().positive().default(60_000),
  MAX_REVISIONS: z.coerce.number().int().min(0).default(3),

  MOCK_LATENCY_MIN_MS: z.coerce.number().int().nonnegative().default(900),
  MOCK_LATENCY_MAX_MS: z.coerce.number().int().nonnegative().default(2_600),
  MOCK_FLAKY_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0.45),
});

export type AppConfig = ReturnType<typeof loadConfig>;

/** Loads `.env` (if present, without overriding real env vars) and validates configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  if (env === process.env) {
    try {
      process.loadEnvFile('.env');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${details}`);
  }
  const e = parsed.data;
  const dataDir = path.resolve(e.DATA_DIR);
  return {
    port: e.PORT,
    host: e.HOST,
    dataDir,
    dbFile: path.join(dataDir, 'buildflow.db'),
    workspaceDir: path.join(dataDir, 'workspaces'),
    corsOrigins: e.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean),
    logLevel: e.LOG_LEVEL,
    gemini: e.GEMINI_API_KEY
      ? { apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL, requestsPerMinute: e.GEMINI_RPM, timeoutMs: e.GEMINI_TIMEOUT_MS }
      : null,
    defaultAgentMode: e.GEMINI_API_KEY ? e.DEFAULT_AGENT_MODE : ('mock' as const),
    engine: {
      taskTimeoutMs: e.TASK_TIMEOUT_MS,
      retryBaseMs: e.RETRY_BASE_MS,
      retryCapMs: e.RETRY_CAP_MS,
      maxRevisions: e.MAX_REVISIONS,
    },
    mock: {
      latencyMinMs: e.MOCK_LATENCY_MIN_MS,
      latencyMaxMs: Math.max(e.MOCK_LATENCY_MIN_MS, e.MOCK_LATENCY_MAX_MS),
      flakyFailureRate: e.MOCK_FLAKY_FAILURE_RATE,
    },
  };
}
