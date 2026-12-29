'use strict';

/**
 * ArenaCore load test.
 *
 * Spawns the real server as a child process, then drives N simulated TCP
 * clients through auth -> queue -> match -> room_state, measuring connect/auth
 * latency and queue-to-match latency. Prints a human summary plus a JSON line
 * prefixed with RESULT_JSON= so numbers can be copied into the README verbatim.
 *
 * Usage: node scripts/loadtest.js [clients] [rampBatch]
 *   clients   total simulated clients (default 1000, rounded down to a
 *             multiple of 4 so every client can be matched 2v2)
 *   rampBatch clients started per 50ms tick (default 100)
 */
const net = require('node:net');
const os = require('node:os');
const { spawn } = require('node:child_process');
const path = require('node:path');

const requestedClients = Number.parseInt(process.argv[2] || '1000', 10);
const rampBatch = Number.parseInt(process.argv[3] || '100', 10);
const clientCount = Math.floor(requestedClients / 4) * 4;

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function summarize(name, values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, v) => sum + v, 0) / (values.length || 1);
  return {
    name,
    count: values.length,
    meanMs: Math.round(mean * 10) / 10,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
      env: {
        ...process.env,
        ARENA_HOST: '127.0.0.1',
        ARENA_TCP_PORT: '0',
        ARENA_HTTP_PORT: '0',
        ARENA_ROOM_SECONDS: '120',
        ARENA_HEARTBEAT_TIMEOUT_MS: '120000',
        ARENA_LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split('\n')) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'listening') {
            child.stdout.off('data', onData);
            resolve({ child, tcpPort: parsed.tcpPort, httpPort: parsed.httpPort });
            return;
          }
        } catch {
          /* partial line */
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    child.once('exit', (code) => reject(new Error(`server exited early with code ${code}`)));
    setTimeout(() => reject(new Error('server did not start within 10s')), 10000);
  });
}

function runClient(index, tcpPort, results) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let queueAt = null;
    let buffer = '';
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (!ok) results.errors += 1;
      socket.destroy();
      resolve();
    };
    const socket = net.connect(tcpPort, '127.0.0.1');
    socket.setNoDelay(true);
    const timeout = setTimeout(() => finish(false), 60000);
    socket.on('connect', () => {
      const rating = 900 + (index % 40) * 10; // 900..1290, inside one widening window
      socket.write(JSON.stringify({ type: 'auth', token: 'loadtest-token', name: `load-${index}`, rating }) + '\n');
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.type === 'welcome') {
          results.connectAuthMs.push(Date.now() - startedAt);
          queueAt = Date.now();
          socket.write(JSON.stringify({ type: 'queue_join' }) + '\n');
        } else if (message.type === 'match_found') {
          results.matchMs.push(Date.now() - queueAt);
          results.matched += 1;
          socket.write(JSON.stringify({ type: 'input', dx: 1, dy: 1 }) + '\n');
        } else if (message.type === 'room_state') {
          results.statesReceived += 1;
          // Hold the connection through ~2 seconds of 20Hz ticks (40 states)
          // so the benchmark covers sustained broadcast load, not just join.
          results.statesPerClient.set(index, (results.statesPerClient.get(index) || 0) + 1);
          if (results.statesPerClient.get(index) >= 40 && !results.stateCounted.has(index)) {
            results.stateCounted.add(index);
            clearTimeout(timeout);
            finish(true);
          }
        } else if (message.type === 'error') {
          clearTimeout(timeout);
          finish(false);
        }
      }
    });
    socket.on('error', () => {
      clearTimeout(timeout);
      finish(false);
    });
  });
}

async function main() {
  const { child, tcpPort, httpPort } = await startServer();
  console.log(`ArenaCore load test: ${clientCount} clients, ramp ${rampBatch}/50ms, tcp=${tcpPort} http=${httpPort}`);
  const results = {
    connectAuthMs: [],
    matchMs: [],
    matched: 0,
    statesReceived: 0,
    statesPerClient: new Map(),
    stateCounted: new Set(),
    errors: 0,
  };
  const wallStarted = Date.now();
  const pending = [];
  for (let start = 0; start < clientCount; start += rampBatch) {
    const batch = [];
    for (let i = start; i < Math.min(clientCount, start + rampBatch); i += 1) {
      batch.push(runClient(i, tcpPort, results));
    }
    pending.push(...batch);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await Promise.all(pending);
  const wallMs = Date.now() - wallStarted;

  let health = null;
  try {
    health = await (await fetch(`http://127.0.0.1:${httpPort}/health`)).json();
  } catch {
    /* server may already be shutting down */
  }

  const summary = {
    date: new Date().toISOString(),
    clients: clientCount,
    rampBatchPer50ms: rampBatch,
    wallMs,
    matched: results.matched,
    errors: results.errors,
    roomStatesReceived: results.statesReceived,
    connectAuth: summarize('connect+auth', results.connectAuthMs),
    queueToMatch: summarize('queue->match', results.matchMs),
    serverHealthAtEnd: health,
    machine: {
      platform: `${os.platform()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model || 'unknown',
      cpuCount: os.cpus().length,
      node: process.version,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
  console.log(`RESULT_JSON=${JSON.stringify(summary)}`);

  child.kill('SIGTERM');
  const exitCode = await new Promise((resolve) => child.once('exit', resolve));
  console.log(`server graceful shutdown exit code: ${exitCode}`);
  if (results.errors > 0 || results.matched !== clientCount) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
