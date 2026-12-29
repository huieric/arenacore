'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Matchmaker } = require('../src/matchmaking');

const solo = (id, rating) => ({ id: `solo_${id}`, players: [{ id, rating }] });

test('forms a 2v2 match from four solo players in one rating bucket', () => {
  const mm = new Matchmaker({ teamSize: 2, bucketWidth: 200 });
  const now = 1_000_000;
  mm.enqueue(solo('a', 1000), now);
  mm.enqueue(solo('b', 1050), now);
  mm.enqueue(solo('c', 1100), now);
  assert.equal(mm.tryMatch(now), null, 'three players cannot fill a 2v2');
  mm.enqueue(solo('d', 1150), now);
  const match = mm.tryMatch(now);
  assert.ok(match);
  assert.equal(match.teams.length, 2);
  assert.equal(match.teams[0].length, 2);
  assert.equal(match.teams[1].length, 2);
  assert.equal(match.ratingSpread, 150);
  assert.equal(mm.queuedPlayers, 0);
});

test('does not match across a wide rating gap until the window grows', () => {
  const mm = new Matchmaker({ teamSize: 2, bucketWidth: 200, windowGrowthPerSecond: 100 });
  const now = 1_000_000;
  mm.enqueue(solo('a', 1000), now);
  mm.enqueue(solo('b', 1050), now);
  mm.enqueue(solo('c', 1100), now);
  mm.enqueue(solo('d', 2000), now);
  assert.equal(mm.tryMatch(now), null, 'rating 2000 is outside the initial 200 window');
  const later = now + 10_000; // window grows to 200 + 10*100 = 1200
  const match = mm.tryMatch(later);
  assert.ok(match, 'after waiting, the window widens enough to match');
  assert.equal(match.waitedMs, 10_000);
});

test('party members are never split across teams', () => {
  const mm = new Matchmaker({ teamSize: 2, bucketWidth: 500 });
  const now = 1_000_000;
  mm.enqueue({ id: 'party_1', players: [{ id: 'a', rating: 1000 }, { id: 'b', rating: 1020 }] }, now);
  mm.enqueue(solo('c', 1010), now);
  mm.enqueue(solo('d', 1030), now);
  const match = mm.tryMatch(now);
  assert.ok(match);
  const teamOf = (id) => match.teams.findIndex((team) => team.some((p) => p.id === id));
  assert.equal(teamOf('a'), teamOf('b'));
});

test('rejects oversized parties and duplicate queue entries', () => {
  const mm = new Matchmaker({ teamSize: 2 });
  const big = mm.enqueue({
    id: 'party_big',
    players: [{ id: 'a', rating: 1000 }, { id: 'b', rating: 1000 }, { id: 'c', rating: 1000 }],
  });
  assert.deepEqual(big, { ok: false, reason: 'party_too_large' });
  assert.equal(mm.enqueue(solo('a', 1000)).ok, true);
  assert.deepEqual(mm.enqueue(solo('a', 1000)), { ok: false, reason: 'already_queued' });
});

test('removePlayer drops the whole unit', () => {
  const mm = new Matchmaker({ teamSize: 2 });
  mm.enqueue({ id: 'party_1', players: [{ id: 'a', rating: 1000 }, { id: 'b', rating: 1000 }] });
  mm.enqueue(solo('c', 1000));
  const removed = mm.removePlayer('a');
  assert.equal(removed.length, 1);
  assert.equal(mm.queuedPlayers, 1);
});
