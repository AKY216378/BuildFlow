import { createBackends } from './agents/backends';
import { buildServer } from './api/server';
import { loadConfig } from './config';
import { openDatabase } from './db/database';
import { Store } from './db/store';
import { Orchestrator, type Logger } from './engine/orchestrator';
import { Workspace } from './workspace/workspace';

async function main() {
  const config = loadConfig();
  const store = new Store(openDatabase(config.dbFile));
  const workspace = new Workspace(config.workspaceDir);

  // The orchestrator logs through Fastify's pino logger once the server exists.
  let logger: Logger = { info: console.log, warn: console.warn, error: console.error };
  const orchestrator = new Orchestrator({
    store,
    workspace,
    backends: createBackends(config),
    settings: config.engine,
    logger: {
      info: (m, d) => logger.info(m, d),
      warn: (m, d) => logger.warn(m, d),
      error: (m, d) => logger.error(m, d),
    },
  });

  const app = await buildServer({
    orchestrator,
    workspace,
    corsOrigins: config.corsOrigins,
    logLevel: config.logLevel,
    gemini: config.gemini ? { model: config.gemini.model } : null,
    defaultAgentMode: config.defaultAgentMode,
  });
  logger = {
    info: (m, d) => app.log.info(d ?? {}, m),
    warn: (m, d) => app.log.warn(d ?? {}, m),
    error: (m, d) => app.log.error(d ?? {}, m),
  };

  // Checkpoint recovery: resume whatever was in flight when the process last stopped.
  const { recoveredRuns } = orchestrator.recover();
  if (recoveredRuns > 0) app.log.info({ recoveredRuns }, 'Recovered in-flight runs from checkpoint');

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    { dataDir: config.dataDir, gemini: config.gemini ? config.gemini.model : 'disabled', cors: config.corsOrigins },
    'BuildFlow server ready',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down; in-flight tasks will resume on next start');
    orchestrator.shutdown();
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
