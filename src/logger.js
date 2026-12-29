'use strict';

/** Structured JSON-lines logger. One JSON object per line on stdout. */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function createLogger(level = 'info', stream = process.stdout) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  function write(lvl, event, fields = {}) {
    if (LEVELS[lvl] < threshold) return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level: lvl,
      event,
      ...fields,
    });
    stream.write(line + '\n');
  }
  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

module.exports = { createLogger };
