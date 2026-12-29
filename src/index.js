'use strict';

const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createArenaServer } = require('./server');

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const server = createArenaServer(config, logger);
  await server.listen();
  logger.info('arenacore_ready', {
    demo: `http://${config.host}:${config.httpPort}/`,
    metrics: `http://${config.host}:${config.httpPort}/metrics`,
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_started', { signal });
    try {
      await server.shutdown();
      process.exit(0);
    } catch (error) {
      logger.error('shutdown_failed', { message: String(error && error.message) });
      process.exit(1);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(JSON.stringify({ level: 'error', event: 'fatal', message: String(error && error.message) }) + '\n');
  process.exit(1);
});
