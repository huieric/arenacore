'use strict';

const { performance } = require('node:perf_hooks');

/**
 * An authoritative arena room.
 *
 * The simulation is intentionally tiny (move on a 100x100 plane, score by
 * standing in the center capture zone) — the point of ArenaCore is the server
 * machinery around it: fixed-rate ticks, input handling, state broadcast,
 * lifecycle, and tick-duration measurement.
 */
const ARENA_SIZE = 100;
const PLAYER_SPEED = 30; // units per second at full input deflection
const ZONE = { x: 50, y: 50, radius: 14 };
const SPAWNS = [
  [{ x: 15, y: 15 }, { x: 15, y: 85 }, { x: 15, y: 35 }, { x: 15, y: 65 }],
  [{ x: 85, y: 85 }, { x: 85, y: 15 }, { x: 85, y: 65 }, { x: 85, y: 35 }],
];

class Room {
  constructor({ id, teams, tickHz = 20, durationSeconds = 60, onState, onEnd, metrics, logger }) {
    this.id = id;
    this.tickHz = tickHz;
    this.durationSeconds = durationSeconds;
    this.onState = onState || (() => {});
    this.onEnd = onEnd || (() => {});
    this.metrics = metrics;
    this.logger = logger;
    this.tick = 0;
    this.startedAt = null;
    this.timer = null;
    this.ended = false;
    this.players = new Map();
    teams.forEach((team, teamIndex) => {
      team.forEach((player, slot) => {
        const spawn = SPAWNS[teamIndex][slot % SPAWNS[teamIndex].length];
        this.players.set(player.id, {
          id: player.id,
          name: player.name,
          team: teamIndex,
          x: spawn.x,
          y: spawn.y,
          dx: 0,
          dy: 0,
          score: 0,
          connected: true,
        });
      });
    });
  }

  start() {
    this.startedAt = Date.now();
    const intervalMs = Math.round(1000 / this.tickHz);
    this.timer = setInterval(() => this.step(1 / this.tickHz), intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.logger?.info('room_started', { roomId: this.id, players: this.players.size });
  }

  setInput(playerId, dx, dy) {
    const player = this.players.get(playerId);
    if (!player) return false;
    const clamp = (v) => Math.max(-1, Math.min(1, Number(v) || 0));
    player.dx = clamp(dx);
    player.dy = clamp(dy);
    return true;
  }

  setConnected(playerId, connected) {
    const player = this.players.get(playerId);
    if (player) player.connected = connected;
  }

  /** Advance the simulation one tick. Split out from the timer for tests. */
  step(dtSeconds) {
    if (this.ended) return null;
    const started = performance.now();
    this.tick += 1;
    for (const player of this.players.values()) {
      const magnitude = Math.hypot(player.dx, player.dy);
      if (magnitude > 0) {
        const scale = Math.min(1, magnitude) / magnitude;
        player.x += player.dx * scale * PLAYER_SPEED * dtSeconds;
        player.y += player.dy * scale * PLAYER_SPEED * dtSeconds;
        player.x = Math.max(0, Math.min(ARENA_SIZE, player.x));
        player.y = Math.max(0, Math.min(ARENA_SIZE, player.y));
      }
      const distToZone = Math.hypot(player.x - ZONE.x, player.y - ZONE.y);
      if (distToZone <= ZONE.radius) player.score += dtSeconds;
    }

    const state = this.snapshot();
    this.onState(state);

    if (this.metrics) {
      const { TICK_BUCKETS_MS } = require('./metrics');
      this.metrics.observe(
        'arenacore_tick_duration_ms',
        performance.now() - started,
        TICK_BUCKETS_MS,
        'Room tick processing duration in milliseconds',
      );
      this.metrics.inc('arenacore_ticks_total', {}, 1, 'Total room ticks processed');
    }

    if (this.tick >= this.durationSeconds * this.tickHz) {
      this.end('time');
    }
    return state;
  }

  snapshot() {
    const teamScores = [0, 0];
    const players = [...this.players.values()].map((p) => {
      teamScores[p.team] += p.score;
      return {
        id: p.id,
        name: p.name,
        team: p.team,
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10,
        score: Math.round(p.score * 10) / 10,
        connected: p.connected,
      };
    });
    return {
      type: 'room_state',
      roomId: this.id,
      tick: this.tick,
      tickHz: this.tickHz,
      remainingSeconds: Math.max(
        0,
        Math.round((this.durationSeconds - this.tick / this.tickHz) * 10) / 10,
      ),
      zone: ZONE,
      teamScores: teamScores.map((s) => Math.round(s * 10) / 10),
      players,
    };
  }

  end(reason = 'time') {
    if (this.ended) return;
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    const state = this.snapshot();
    const [a, b] = state.teamScores;
    const winner = a === b ? null : a > b ? 0 : 1;
    this.logger?.info('room_ended', { roomId: this.id, reason, winner, ticks: this.tick });
    this.onEnd({ type: 'match_end', roomId: this.id, reason, winner, teamScores: state.teamScores, players: state.players });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.ended = true;
  }
}

module.exports = { Room, ARENA_SIZE, ZONE };
