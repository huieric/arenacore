'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/room');
const { Metrics } = require('../src/metrics');

function makeRoom(overrides = {}) {
  const states = [];
  const ends = [];
  const metrics = new Metrics();
  const room = new Room({
    id: 'room_test',
    teams: [
      [{ id: 'a', name: 'alice' }, { id: 'b', name: 'bob' }],
      [{ id: 'c', name: 'carol' }, { id: 'd', name: 'dave' }],
    ],
    tickHz: 20,
    durationSeconds: 2,
    metrics,
    onState: (s) => states.push(s),
    onEnd: (r) => ends.push(r),
    ...overrides,
  });
  return { room, states, ends, metrics };
}

test('tick moves players by input and clamps to the arena', () => {
  const { room } = makeRoom();
  const before = room.snapshot().players.find((p) => p.id === 'a');
  room.setInput('a', 1, 0);
  for (let i = 0; i < 20; i += 1) room.step(1 / 20); // 1 second
  const after = room.snapshot().players.find((p) => p.id === 'a');
  assert.ok(after.x > before.x, 'player moved right');
  assert.ok(after.x <= 100, 'player clamped inside arena');
  room.setInput('a', 100, 100); // absurd input is clamped, not amplified
  const speedBefore = { ...room.players.get('a') };
  room.step(1 / 20);
  const moved = Math.hypot(room.players.get('a').x - speedBefore.x, room.players.get('a').y - speedBefore.y);
  assert.ok(moved <= 30 / 20 + 0.001, `per-tick movement capped by speed, moved ${moved}`);
});

test('standing in the capture zone scores, and the room ends on time', () => {
  const { room, ends, metrics } = makeRoom();
  // Teleport alice into the zone for the test, then tick the full duration.
  const alice = room.players.get('a');
  alice.x = 50;
  alice.y = 50;
  for (let i = 0; i < 40; i += 1) room.step(1 / 20); // 2 seconds at 20Hz
  assert.equal(ends.length, 1);
  assert.equal(ends[0].winner, 0);
  assert.ok(ends[0].teamScores[0] > 1.9);
  assert.equal(metrics.counterValue('arenacore_ticks_total'), 40);
  const rendered = metrics.render();
  assert.match(rendered, /arenacore_tick_duration_ms_bucket\{le="\+Inf"\} 40/);
});

test('draw when nobody scores', () => {
  const { room, ends } = makeRoom({ durationSeconds: 1 });
  for (let i = 0; i < 20; i += 1) room.step(1 / 20);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].winner, null);
});
