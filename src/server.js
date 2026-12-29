'use strict';

const net = require('node:net');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Matchmaker } = require('./matchmaking');
const { Room } = require('./room');
const { Metrics } = require('./metrics');

const DEMO_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');

/**
 * ArenaCore server: newline-delimited JSON over TCP for game traffic, plus a
 * small HTTP surface for /health, /metrics, a JSON state snapshot and a demo
 * page. Standard library only — no WebSocket framing to get wrong, and TCP
 * NDJSON is what a lot of real game backends speak internally anyway.
 */
function createArenaServer(config, logger) {
  const metrics = new Metrics();
  const matchmaker = new Matchmaker({
    teamSize: config.teamSize,
    bucketWidth: config.ratingBucketWidth,
    windowGrowthPerSecond: config.ratingWindowGrowthPerSecond,
  });

  const players = new Map(); // playerId -> player
  const playersByName = new Map(); // name -> player
  const parties = new Map(); // partyId -> {id, leaderId, memberIds:Set}
  const rooms = new Map(); // roomId -> Room
  const bots = new Set();
  let playerSeq = 0;
  let partySeq = 0;
  let roomSeq = 0;
  let botSeq = 0;
  const startedAt = Date.now();
  let demoHtml = '<!doctype html><title>ArenaCore</title><p>ArenaCore demo file missing.</p>';
  try {
    demoHtml = fs.readFileSync(DEMO_HTML_PATH, 'utf8');
  } catch {
    logger.warn('demo_page_missing', { path: DEMO_HTML_PATH });
  }

  function refreshGauges() {
    metrics.setGauge('arenacore_connections_current', players.size, {}, 'Currently connected players');
    metrics.setGauge('arenacore_rooms_current', rooms.size, {}, 'Currently active rooms');
    metrics.setGauge('arenacore_queue_players', matchmaker.queuedPlayers, {}, 'Players waiting in matchmaking queue');
    metrics.setGauge('arenacore_parties_current', parties.size, {}, 'Currently existing parties');
  }

  function send(player, message) {
    if (!player || player.closed) return;
    try {
      player.sendLine(JSON.stringify(message));
    } catch {
      disconnect(player, 'send_failed');
    }
  }

  function sendError(player, code, message) {
    send(player, { type: 'error', code, message });
  }

  function friendStatus(player) {
    return [...player.friends].map((name) => {
      const friend = playersByName.get(name);
      return { name, online: Boolean(friend), playerId: friend ? friend.id : null };
    });
  }

  function notifyWatchers(player, online) {
    for (const other of players.values()) {
      if (other.friends.has(player.name)) {
        send(other, { type: 'presence_update', name: player.name, playerId: player.id, online });
      }
    }
  }

  function partySnapshot(party) {
    return {
      type: 'party_update',
      partyId: party.id,
      leaderId: party.leaderId,
      members: [...party.memberIds].map((id) => {
        const member = players.get(id);
        return member
          ? { playerId: id, name: member.name, rating: member.rating, online: true }
          : { playerId: id, name: null, rating: null, online: false };
      }),
    };
  }

  function broadcastParty(party) {
    const snapshot = partySnapshot(party);
    for (const id of party.memberIds) send(players.get(id), snapshot);
  }

  function leaveParty(player) {
    if (!player.partyId) return;
    const party = parties.get(player.partyId);
    player.partyId = null;
    if (!party) return;
    party.memberIds.delete(player.id);
    matchmaker.removePlayer(player.id);
    if (party.memberIds.size === 0) {
      parties.delete(party.id);
    } else {
      if (party.leaderId === player.id) {
        party.leaderId = [...party.memberIds][0];
      }
      broadcastParty(party);
    }
    refreshGauges();
  }

  function disconnect(player, reason = 'closed') {
    if (!player || player.closed) return;
    player.closed = true;
    matchmaker.removePlayer(player.id);
    leaveParty(player);
    if (player.roomId) {
      const room = rooms.get(player.roomId);
      if (room) room.setConnected(player.id, false);
      player.roomId = null;
    }
    players.delete(player.id);
    if (playersByName.get(player.name) === player) playersByName.delete(player.name);
    bots.delete(player);
    notifyWatchers(player, false);
    if (player.socket && !player.socket.destroyed) player.socket.destroy();
    metrics.inc('arenacore_disconnections_total', { reason }, 1, 'Total disconnections by reason');
    refreshGauges();
    logger.debug('player_disconnected', { playerId: player.id, name: player.name, reason });
  }

  function registerPlayer({ name, rating, sendLine, socket = null, isBot = false }) {
    playerSeq += 1;
    const player = {
      id: `p_${playerSeq}`,
      name,
      rating,
      friends: new Set(),
      partyId: null,
      roomId: null,
      lastSeen: Date.now(),
      closed: false,
      isBot,
      socket,
      sendLine,
      sessionId: crypto.randomBytes(8).toString('hex'),
    };
    players.set(player.id, player);
    playersByName.set(name, player);
    if (isBot) bots.add(player);
    metrics.inc('arenacore_connections_total', {}, 1, 'Total accepted connections');
    refreshGauges();
    notifyWatchers(player, true);
    return player;
  }

  function createMatch(match) {
    roomSeq += 1;
    const roomId = `room_${roomSeq}`;
    const roomPlayers = match.teams.flat();
    const room = new Room({
      id: roomId,
      teams: match.teams.map((team) =>
        team.map((entry) => {
          const player = players.get(entry.id);
          return { id: entry.id, name: player ? player.name : entry.id };
        }),
      ),
      tickHz: config.tickHz,
      durationSeconds: config.roomSeconds,
      metrics,
      logger,
      onState: (state) => {
        const line = JSON.stringify(state);
        for (const entry of roomPlayers) {
          const player = players.get(entry.id);
          if (player && !player.closed) {
            try {
              player.sendLine(line);
            } catch {
              disconnect(player, 'send_failed');
            }
          }
        }
      },
      onEnd: (result) => {
        const line = JSON.stringify(result);
        for (const entry of roomPlayers) {
          const player = players.get(entry.id);
          if (!player) continue;
          if (player.roomId === roomId) player.roomId = null;
          if (!player.closed) {
            try {
              player.sendLine(line);
            } catch {
              /* cleaned up below for bots; humans keep their socket */
            }
          }
          if (player.isBot) disconnect(player, 'bot_match_end');
        }
        rooms.delete(roomId);
        refreshGauges();
      },
    });
    rooms.set(roomId, room);
    match.teams.forEach((team, teamIndex) => {
      for (const entry of team) {
        const player = players.get(entry.id);
        if (!player) continue;
        player.roomId = roomId;
        send(player, {
          type: 'match_found',
          roomId,
          team: teamIndex,
          tickHz: config.tickHz,
          durationSeconds: config.roomSeconds,
          ratingSpread: match.ratingSpread,
          waitedMs: match.waitedMs,
          teammates: team.map((t) => t.id),
          opponents: match.teams[1 - teamIndex].map((t) => t.id),
        });
      }
    });
    metrics.inc('arenacore_matches_created_total', {}, 1, 'Total matches created');
    refreshGauges();
    logger.info('match_created', {
      roomId,
      players: roomPlayers.length,
      ratingSpread: match.ratingSpread,
      waitedMs: match.waitedMs,
    });
    room.start();
    return room;
  }

  function runMatchmaking() {
    let match = matchmaker.tryMatch();
    while (match) {
      createMatch(match);
      match = matchmaker.tryMatch();
    }
    refreshGauges();
  }

  function handleMessage(player, message) {
    player.lastSeen = Date.now();
    const type = message && message.type;
    metrics.inc('arenacore_messages_total', { type: String(type || 'unknown').slice(0, 32) }, 1, 'Total client messages by type');
    switch (type) {
      case 'ping':
        send(player, { type: 'pong', ts: Date.now() });
        break;
      case 'presence': {
        const online = [...players.values()]
          .slice(0, 100)
          .map((p) => ({ playerId: p.id, name: p.name, rating: p.rating }));
        send(player, { type: 'presence', online, onlineCount: players.size, friends: friendStatus(player) });
        break;
      }
      case 'friend_add': {
        const name = String(message.name || '').trim();
        if (!name || name === player.name) {
          sendError(player, 'invalid_friend', 'friend name must be another player');
          break;
        }
        player.friends.add(name);
        send(player, { type: 'friend_list', friends: friendStatus(player) });
        break;
      }
      case 'friend_remove':
        player.friends.delete(String(message.name || '').trim());
        send(player, { type: 'friend_list', friends: friendStatus(player) });
        break;
      case 'party_create': {
        leaveParty(player);
        partySeq += 1;
        const party = { id: `party_${partySeq}`, leaderId: player.id, memberIds: new Set([player.id]) };
        parties.set(party.id, party);
        player.partyId = party.id;
        broadcastParty(party);
        refreshGauges();
        break;
      }
      case 'party_join': {
        const party = parties.get(String(message.partyId || ''));
        if (!party) {
          sendError(player, 'party_not_found', 'no such party');
          break;
        }
        if (party.memberIds.size >= config.teamSize) {
          sendError(player, 'party_full', 'party is full for this team size');
          break;
        }
        leaveParty(player);
        party.memberIds.add(player.id);
        player.partyId = party.id;
        broadcastParty(party);
        refreshGauges();
        break;
      }
      case 'party_invite': {
        const party = player.partyId ? parties.get(player.partyId) : null;
        if (!party) {
          sendError(player, 'no_party', 'create a party first');
          break;
        }
        const target = playersByName.get(String(message.name || '').trim());
        if (!target) {
          sendError(player, 'player_offline', 'invited player is not online');
          break;
        }
        send(target, { type: 'party_invite', partyId: party.id, from: player.name });
        send(player, { type: 'party_invite_sent', partyId: party.id, to: target.name });
        break;
      }
      case 'party_leave':
        leaveParty(player);
        send(player, { type: 'party_left' });
        break;
      case 'queue_join': {
        if (player.roomId) {
          sendError(player, 'already_in_room', 'finish the current match first');
          break;
        }
        let unitPlayers = [player];
        let unitId = `solo_${player.id}`;
        if (player.partyId) {
          const party = parties.get(player.partyId);
          if (!party || party.leaderId !== player.id) {
            sendError(player, 'not_party_leader', 'only the party leader can queue the party');
            break;
          }
          unitPlayers = [...party.memberIds].map((id) => players.get(id)).filter(Boolean);
          unitId = party.id;
        }
        const result = matchmaker.enqueue({
          id: unitId,
          players: unitPlayers.map((p) => ({ id: p.id, rating: p.rating })),
        });
        if (!result.ok) {
          sendError(player, result.reason, `cannot queue: ${result.reason}`);
          break;
        }
        for (const member of unitPlayers) {
          send(member, { type: 'queue_update', queued: true, queuePlayers: matchmaker.queuedPlayers });
        }
        refreshGauges();
        runMatchmaking();
        break;
      }
      case 'queue_leave': {
        const removed = matchmaker.removePlayer(player.id);
        send(player, { type: 'queue_update', queued: false, removed: removed.length > 0 });
        refreshGauges();
        break;
      }
      case 'input': {
        const room = player.roomId ? rooms.get(player.roomId) : null;
        if (room) room.setInput(player.id, message.dx, message.dy);
        break;
      }
      default:
        sendError(player, 'unknown_type', `unknown message type: ${String(type)}`);
    }
  }

  function handleAuth(socket, message) {
    const token = String(message.token || '');
    const name = String(message.name || '').trim().slice(0, 32);
    if (token.length < 4) {
      socket.write(JSON.stringify({ type: 'error', code: 'invalid_token', message: 'token must be at least 4 characters (auth stub)' }) + '\n');
      socket.destroy();
      return null;
    }
    if (!name) {
      socket.write(JSON.stringify({ type: 'error', code: 'invalid_name', message: 'name is required' }) + '\n');
      socket.destroy();
      return null;
    }
    if (playersByName.has(name)) {
      socket.write(JSON.stringify({ type: 'error', code: 'name_taken', message: 'name already online' }) + '\n');
      socket.destroy();
      return null;
    }
    const rating = Math.max(0, Math.min(4000, Number(message.rating) || 1000));
    const player = registerPlayer({
      name,
      rating,
      socket,
      sendLine: (line) => {
        if (!socket.destroyed) socket.write(line + '\n');
      },
    });
    metrics.inc('arenacore_auth_total', {}, 1, 'Total successful authentications');
    send(player, {
      type: 'welcome',
      playerId: player.id,
      sessionId: player.sessionId,
      name: player.name,
      rating: player.rating,
      tickHz: config.tickHz,
      teamSize: config.teamSize,
    });
    logger.debug('player_authed', { playerId: player.id, name: player.name, rating: player.rating });
    return player;
  }

  const tcpServer = net.createServer((socket) => {
    socket.setNoDelay(true);
    let player = null;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > config.maxMessageBytes * 4) {
        socket.destroy();
        return;
      }
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
        if (!line) continue;
        if (line.length > config.maxMessageBytes) {
          if (player) sendError(player, 'message_too_large', 'message exceeds size limit');
          continue;
        }
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          if (player) sendError(player, 'invalid_json', 'each line must be a JSON object');
          continue;
        }
        if (!player) {
          if (message.type !== 'auth') {
            socket.write(JSON.stringify({ type: 'error', code: 'auth_required', message: 'first message must be auth' }) + '\n');
            socket.destroy();
            return;
          }
          player = handleAuth(socket, message);
          if (!player) return;
        } else {
          handleMessage(player, message);
        }
      }
    });
    socket.on('close', () => {
      if (player) disconnect(player, 'socket_closed');
    });
    socket.on('error', () => {
      if (player) disconnect(player, 'socket_error');
    });
  });

  function stateSnapshot() {
    return {
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      connections: players.size,
      queuePlayers: matchmaker.queuedPlayers,
      parties: parties.size,
      rooms: [...rooms.values()].slice(0, 24).map((room) => room.snapshot()),
      roomCount: rooms.size,
      matchesCreated: metrics.counterValue('arenacore_matches_created_total'),
      ticksTotal: metrics.counterValue('arenacore_ticks_total'),
    };
  }

  function spawnBots(count) {
    const capped = Math.max(0, Math.min(count, 400 - bots.size));
    let spawned = 0;
    for (let i = 0; i < capped; i += 1) {
      botSeq += 1;
      const name = `bot-${botSeq}`;
      if (playersByName.has(name)) continue;
      // Deterministic spread so demo bots always find matches quickly.
      const rating = 1000 + (botSeq % 8) * 25;
      const bot = registerPlayer({
        name,
        rating,
        isBot: true,
        sendLine: () => {},
      });
      const result = matchmaker.enqueue({ id: `solo_${bot.id}`, players: [{ id: bot.id, rating: bot.rating }] });
      if (result.ok) spawned += 1;
      else disconnect(bot, 'bot_queue_failed');
    }
    runMatchmaking();
    return spawned;
  }

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(demoHtml);
    } else if (req.method === 'GET' && url.pathname === '/health') {
      json(200, {
        status: 'ok',
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        connections: players.size,
        rooms: rooms.size,
        queuePlayers: matchmaker.queuedPlayers,
      });
    } else if (req.method === 'GET' && url.pathname === '/metrics') {
      refreshGauges();
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(metrics.render());
    } else if (req.method === 'GET' && url.pathname === '/api/state') {
      json(200, stateSnapshot());
    } else if (req.method === 'POST' && url.pathname === '/api/simulate') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      req.on('end', () => {
        let count = 20;
        try {
          count = Number(JSON.parse(body || '{}').count) || 20;
        } catch {
          /* default */
        }
        const spawned = spawnBots(count);
        json(200, { spawned, note: 'simulated demo bots, not real users', ...stateSnapshot() });
      });
    } else {
      json(404, { error: 'not_found', path: url.pathname });
    }
  });

  const matchmakingTimer = setInterval(runMatchmaking, config.matchmakingIntervalMs);
  matchmakingTimer.unref();
  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const player of [...players.values()]) {
      if (player.isBot) {
        player.lastSeen = now;
        continue;
      }
      if (now - player.lastSeen > config.heartbeatTimeoutMs) {
        sendError(player, 'heartbeat_timeout', 'no message received within heartbeat window');
        disconnect(player, 'heartbeat_timeout');
      }
    }
  }, 1000);
  heartbeatTimer.unref();
  const botTimer = setInterval(() => {
    for (const bot of bots) {
      if (!bot.roomId) continue;
      const room = rooms.get(bot.roomId);
      if (!room) continue;
      const self = room.players.get(bot.id);
      if (!self) continue;
      const dx = 50 - self.x + (Math.random() * 20 - 10);
      const dy = 50 - self.y + (Math.random() * 20 - 10);
      const magnitude = Math.hypot(dx, dy) || 1;
      room.setInput(bot.id, dx / magnitude, dy / magnitude);
    }
  }, 500);
  botTimer.unref();

  refreshGauges();

  return {
    metrics,
    matchmaker,
    players,
    rooms,
    parties,
    stateSnapshot,
    spawnBots,
    listen() {
      return new Promise((resolve, reject) => {
        tcpServer.once('error', reject);
        tcpServer.listen(config.tcpPort, config.host, () => {
          httpServer.once('error', reject);
          httpServer.listen(config.httpPort, config.host, () => {
            const tcpAddress = tcpServer.address();
            const httpAddress = httpServer.address();
            logger.info('listening', {
              host: config.host,
              tcpPort: tcpAddress.port,
              httpPort: httpAddress.port,
              tickHz: config.tickHz,
              teamSize: config.teamSize,
            });
            resolve({ tcpPort: tcpAddress.port, httpPort: httpAddress.port });
          });
        });
      });
    },
    async shutdown() {
      clearInterval(matchmakingTimer);
      clearInterval(heartbeatTimer);
      clearInterval(botTimer);
      for (const room of rooms.values()) room.stop();
      for (const player of [...players.values()]) disconnect(player, 'server_shutdown');
      await Promise.all([
        new Promise((resolve) => tcpServer.close(() => resolve())),
        new Promise((resolve) => httpServer.close(() => resolve())),
      ]);
      logger.info('shutdown_complete', {});
    },
  };
}

module.exports = { createArenaServer };
