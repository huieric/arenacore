'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { createArenaServer } = require('../src/server');

const silentLogger = createLogger('error', { write: () => {} });

function testConfig(overrides = {}) {
  return {
    ...loadConfig({}),
    host: '127.0.0.1',
    tcpPort: 0,
    httpPort: 0,
    roomSeconds: 3,
    matchmakingIntervalMs: 20,
    heartbeatTimeoutMs: 60000,
    ...overrides,
  };
}

class TestClient {
  constructor(port) {
    this.messages = [];
    this.waiters = [];
    this.buffer = '';
    this.socket = net.connect(port, '127.0.0.1');
    this.socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let index = this.buffer.indexOf('\n');
      while (index >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf('\n');
        if (!line) continue;
        const message = JSON.parse(line);
        this.messages.push(message);
        this.waiters = this.waiters.filter(({ type, resolve }) => {
          if (message.type === type) {
            resolve(message);
            return false;
          }
          return true;
        });
      }
    });
  }

  send(message) {
    this.socket.write(JSON.stringify(message) + '\n');
  }

  waitFor(type, timeoutMs = 5000) {
    const existing = this.messages.find((m) => m.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        type,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  }

  close() {
    this.socket.destroy();
  }
}

async function authedClient(port, name, rating = 1000) {
  const client = new TestClient(port);
  await new Promise((resolve) => client.socket.once('connect', resolve));
  client.send({ type: 'auth', token: 'test-token', name, rating });
  client.welcome = await client.waitFor('welcome');
  return client;
}

test('auth, presence, friends, party, matchmaking, room ticks, metrics', async (t) => {
  const server = createArenaServer(testConfig(), silentLogger);
  const { tcpPort, httpPort } = await server.listen();
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await server.shutdown();
  });

  const alice = await authedClient(tcpPort, 'alice', 1000);
  const bob = await authedClient(tcpPort, 'bob', 1040);
  const carol = await authedClient(tcpPort, 'carol', 1080);
  const dave = await authedClient(tcpPort, 'dave', 1120);
  clients.push(alice, bob, carol, dave);
  assert.ok(alice.welcome.playerId);
  assert.ok(alice.welcome.sessionId);

  // Presence + friend list with online status.
  alice.send({ type: 'friend_add', name: 'bob' });
  const friendList = await alice.waitFor('friend_list');
  assert.deepEqual(friendList.friends, [{ name: 'bob', online: true, playerId: bob.welcome.playerId }]);
  alice.send({ type: 'presence' });
  const presence = await alice.waitFor('presence');
  assert.equal(presence.onlineCount, 4);

  // Heartbeat.
  alice.send({ type: 'ping' });
  await alice.waitFor('pong');

  // Party: alice creates, bob joins; they must land on the same team.
  alice.send({ type: 'party_create' });
  const partyUpdate = await alice.waitFor('party_update');
  bob.send({ type: 'party_join', partyId: partyUpdate.partyId });
  await bob.waitFor('party_update');

  alice.send({ type: 'queue_join' });
  carol.send({ type: 'queue_join' });
  dave.send({ type: 'queue_join' });

  const matches = await Promise.all(clients.map((c) => c.waitFor('match_found')));
  assert.equal(new Set(matches.map((m) => m.roomId)).size, 1, 'all four in one room');
  assert.equal(matches[0].team, matches[1].team, 'party members share a team');
  assert.notEqual(matches[0].team, matches[2].team);

  // Authoritative state ticks arrive; input moves the player.
  alice.send({ type: 'input', dx: 1, dy: 1 });
  const state = await alice.waitFor('room_state');
  assert.equal(state.players.length, 4);
  assert.equal(state.tickHz, 20);

  // HTTP surface.
  const health = await (await fetch(`http://127.0.0.1:${httpPort}/health`)).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.connections, 4);
  assert.equal(health.rooms, 1);
  const metricsText = await (await fetch(`http://127.0.0.1:${httpPort}/metrics`)).text();
  assert.match(metricsText, /arenacore_matches_created_total 1/);
  assert.match(metricsText, /arenacore_connections_current 4/);
  assert.match(metricsText, /arenacore_tick_duration_ms_bucket/);
  const demo = await (await fetch(`http://127.0.0.1:${httpPort}/`)).text();
  assert.match(demo, /ArenaCore/);
});

test('rejects unauthenticated and bad-token connections', async (t) => {
  const server = createArenaServer(testConfig(), silentLogger);
  const { tcpPort } = await server.listen();
  t.after(() => server.shutdown());

  const noAuth = new TestClient(tcpPort);
  await new Promise((resolve) => noAuth.socket.once('connect', resolve));
  noAuth.send({ type: 'presence' });
  const error1 = await noAuth.waitFor('error');
  assert.equal(error1.code, 'auth_required');
  noAuth.close();

  const badToken = new TestClient(tcpPort);
  await new Promise((resolve) => badToken.socket.once('connect', resolve));
  badToken.send({ type: 'auth', token: 'x', name: 'mallory' });
  const error2 = await badToken.waitFor('error');
  assert.equal(error2.code, 'invalid_token');
  badToken.close();
});

test('heartbeat timeout disconnects silent clients', async (t) => {
  const server = createArenaServer(
    testConfig({ heartbeatTimeoutMs: 300 }),
    silentLogger,
  );
  const { tcpPort } = await server.listen();
  t.after(() => server.shutdown());

  const silent = await authedClient(tcpPort, 'silent');
  const error = await silent.waitFor('error', 4000);
  assert.equal(error.code, 'heartbeat_timeout');
  silent.close();
});

test('demo bot simulation spawns, matches and reports state', async (t) => {
  const server = createArenaServer(testConfig({ roomSeconds: 30 }), silentLogger);
  const { httpPort } = await server.listen();
  t.after(() => server.shutdown());

  const response = await (
    await fetch(`http://127.0.0.1:${httpPort}/api/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 8 }),
    })
  ).json();
  assert.equal(response.spawned, 8);
  assert.equal(response.roomCount, 2);
  assert.match(response.note, /not real users/);
});
