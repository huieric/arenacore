'use strict';

/**
 * Rating-bucket matchmaking.
 *
 * Players queue either solo or as a party unit (a party is never split across
 * teams). A match needs `teamSize * 2` players split into two teams of
 * `teamSize`. Candidate selection is anchored on the longest-waiting unit so
 * nobody starves: the acceptable rating window starts at `bucketWidth` and
 * grows the longer the anchor has waited, trading match quality for wait time
 * the way production matchmakers do.
 */
class Matchmaker {
  constructor({ teamSize = 2, bucketWidth = 200, windowGrowthPerSecond = 100 } = {}) {
    this.teamSize = teamSize;
    this.matchSize = teamSize * 2;
    this.bucketWidth = bucketWidth;
    this.windowGrowthPerSecond = windowGrowthPerSecond;
    this.units = []; // {id, players:[{id, rating}], rating, enqueuedAt}
    this.queuedPlayerIds = new Set();
  }

  get queuedPlayers() {
    return this.queuedPlayerIds.size;
  }

  /**
   * Enqueue a unit (solo player or party). Returns {ok} or {ok:false, reason}.
   */
  enqueue(unit, now = Date.now()) {
    if (!unit || !Array.isArray(unit.players) || unit.players.length === 0) {
      return { ok: false, reason: 'empty_unit' };
    }
    if (unit.players.length > this.teamSize) {
      return { ok: false, reason: 'party_too_large' };
    }
    for (const player of unit.players) {
      if (this.queuedPlayerIds.has(player.id)) {
        return { ok: false, reason: 'already_queued' };
      }
    }
    const rating = unit.players.reduce((sum, p) => sum + p.rating, 0) / unit.players.length;
    const entry = { id: unit.id, players: unit.players, rating, enqueuedAt: now };
    this.units.push(entry);
    for (const player of unit.players) this.queuedPlayerIds.add(player.id);
    return { ok: true, entry };
  }

  /** Remove every unit containing this player. Returns removed units. */
  removePlayer(playerId) {
    const removed = [];
    this.units = this.units.filter((unit) => {
      if (unit.players.some((p) => p.id === playerId)) {
        removed.push(unit);
        for (const p of unit.players) this.queuedPlayerIds.delete(p.id);
        return false;
      }
      return true;
    });
    return removed;
  }

  windowFor(unit, now) {
    const waitedSeconds = Math.max(0, (now - unit.enqueuedAt) / 1000);
    return this.bucketWidth + waitedSeconds * this.windowGrowthPerSecond;
  }

  /**
   * Try to form one match. Returns {teams: [[player...], [player...]],
   * ratingSpread, waitedMs} or null if no fair match exists yet.
   */
  tryMatch(now = Date.now()) {
    if (this.queuedPlayers < this.matchSize) return null;
    const sorted = [...this.units].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
    const anchor = sorted[0];
    const window = this.windowFor(anchor, now);
    const candidates = sorted.filter(
      (unit) => unit === anchor || Math.abs(unit.rating - anchor.rating) <= window,
    );
    if (candidates.reduce((sum, u) => sum + u.players.length, 0) < this.matchSize) {
      return null;
    }

    // Search combinations of units (anchor included) that fill the match and
    // can be partitioned into two full teams without splitting a party.
    // Candidate pool is capped so the combinatorics stay trivially cheap.
    const pool = candidates.slice(0, 24);
    const others = pool.filter((u) => u !== anchor);
    let best = null;

    const consider = (chosen) => {
      const total = chosen.reduce((sum, u) => sum + u.players.length, 0);
      if (total !== this.matchSize) return;
      const teams = this.partition(chosen);
      if (!teams) return;
      const ratings = chosen.flatMap((u) => u.players.map((p) => p.rating));
      const spread = Math.max(...ratings) - Math.min(...ratings);
      if (!best || spread < best.spread) best = { chosen: [...chosen], teams, spread };
    };

    const search = (index, chosen, size) => {
      if (size > this.matchSize) return;
      if (size === this.matchSize) {
        consider(chosen);
        return;
      }
      if (index >= others.length) return;
      // Prune: even taking everything left cannot fill the match.
      search(index + 1, chosen, size);
      chosen.push(others[index]);
      search(index + 1, chosen, size + others[index].players.length);
      chosen.pop();
    };
    search(0, [anchor], anchor.players.length);

    if (!best) return null;

    const chosenIds = new Set(best.chosen.map((u) => u.id));
    this.units = this.units.filter((u) => !chosenIds.has(u.id));
    for (const unit of best.chosen) {
      for (const p of unit.players) this.queuedPlayerIds.delete(p.id);
    }
    return {
      teams: best.teams,
      ratingSpread: best.spread,
      waitedMs: now - anchor.enqueuedAt,
    };
  }

  /** Partition units into two teams of teamSize, or null if impossible. */
  partition(units) {
    const teamA = [];
    const teamB = [];
    const place = (index, sizeA, sizeB) => {
      if (index === units.length) {
        return sizeA === this.teamSize && sizeB === this.teamSize;
      }
      const unit = units[index];
      if (sizeA + unit.players.length <= this.teamSize) {
        teamA.push(unit);
        if (place(index + 1, sizeA + unit.players.length, sizeB)) return true;
        teamA.pop();
      }
      if (sizeB + unit.players.length <= this.teamSize) {
        teamB.push(unit);
        if (place(index + 1, sizeA, sizeB + unit.players.length)) return true;
        teamB.pop();
      }
      return false;
    };
    if (!place(0, 0, 0)) return null;
    return [
      teamA.flatMap((u) => u.players),
      teamB.flatMap((u) => u.players),
    ];
  }
}

module.exports = { Matchmaker };
