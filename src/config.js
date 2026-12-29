'use strict';

/**
 * Configuration via environment variables. Every knob has a sane default so
 * `node src/index.js` works with zero setup.
 */
function intFromEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid integer for ${name}: ${JSON.stringify(raw)}`);
  }
  return value;
}

function loadConfig(env = process.env) {
  const config = {
    host: env.ARENA_HOST || '127.0.0.1',
    tcpPort: intFromEnv(env, 'ARENA_TCP_PORT', 7777),
    httpPort: intFromEnv(env, 'ARENA_HTTP_PORT', 8080),
    tickHz: intFromEnv(env, 'ARENA_TICK_HZ', 20),
    roomSeconds: intFromEnv(env, 'ARENA_ROOM_SECONDS', 60),
    teamSize: intFromEnv(env, 'ARENA_TEAM_SIZE', 2),
    heartbeatTimeoutMs: intFromEnv(env, 'ARENA_HEARTBEAT_TIMEOUT_MS', 30000),
    matchmakingIntervalMs: intFromEnv(env, 'ARENA_MATCHMAKING_INTERVAL_MS', 100),
    ratingBucketWidth: intFromEnv(env, 'ARENA_RATING_BUCKET_WIDTH', 200),
    ratingWindowGrowthPerSecond: intFromEnv(env, 'ARENA_RATING_WINDOW_GROWTH', 100),
    maxMessageBytes: intFromEnv(env, 'ARENA_MAX_MESSAGE_BYTES', 16384),
    logLevel: env.ARENA_LOG_LEVEL || 'info',
  };
  if (config.tickHz < 1 || config.tickHz > 120) {
    throw new Error(`ARENA_TICK_HZ must be between 1 and 120, got ${config.tickHz}`);
  }
  if (config.teamSize < 1 || config.teamSize > 8) {
    throw new Error(`ARENA_TEAM_SIZE must be between 1 and 8, got ${config.teamSize}`);
  }
  return config;
}

module.exports = { loadConfig };
