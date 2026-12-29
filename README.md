# ArenaCore

A realtime game server core in plain Node.js — presence and friend lists,
party formation, rating-bucket matchmaking, authoritative room sessions with
a fixed-rate tick loop, heartbeat/timeout handling, graceful shutdown, and
Prometheus-style metrics.

**Standard library only.** No npm installs, no external dependencies. If you
have Node.js ≥ 20, you can run it.

> ArenaCore is a personal open-source project started in 2026 to demonstrate
> game-server backend engineering in the open. It is not a production service,
> has no real users, and is not affiliated with any game studio. The arena
> simulation itself is deliberately tiny; the point is the server machinery
> around it.

## Quick start

```bash
node src/index.js
# {"event":"listening","tcpPort":7777,"httpPort":8080,...}
```

- Demo page: <http://127.0.0.1:8080/> — spawn simulated bots and watch them
  queue, match, and fight for the capture zone.
- Health: <http://127.0.0.1:8080/health>
- Metrics: <http://127.0.0.1:8080/metrics>
- Tests: `node --test`
- Load test: `node scripts/loadtest.js 2000 200`

Talk to it with any TCP client. One JSON object per line:

```bash
nc 127.0.0.1 7777
{"type":"auth","token":"demo-token","name":"alice","rating":1200}
{"type":"queue_join"}
```

## Architecture

```
                        ┌────────────────────────────────────────────┐
  game clients ──TCP──► │  ArenaCore (single Node.js process)        │
  (NDJSON)              │                                            │
                        │  ┌──────────┐  ┌────────────┐  ┌────────┐  │
                        │  │ presence │  │  parties   │  │ auth   │  │
                        │  │ +friends │  │            │  │ (stub) │  │
                        │  └──────────┘  └────────────┘  └────────┘  │
                        │  ┌──────────────────┐  ┌────────────────┐  │
                        │  │ matchmaker       │─►│ rooms          │  │
                        │  │ rating buckets,  │  │ 20Hz tick loop │  │
                        │  │ window widening  │  │ state broadcast│  │
                        │  └──────────────────┘  └────────────────┘  │
                        │  heartbeat sweep · graceful shutdown       │
                        └───────────────┬────────────────────────────┘
  browser / Prometheus ──HTTP───────────┘
        /  demo page · /health · /metrics · /api/state · /api/simulate
```

| Module | Responsibility |
|---|---|
| `src/server.js` | TCP NDJSON protocol, presence/friends, parties, queue wiring, HTTP surface, demo bots, heartbeat sweep, shutdown |
| `src/matchmaking.js` | Rating-bucket matchmaking: party-safe units, longest-waiting anchor, rating window that widens with wait time, minimum-spread team partition |
| `src/room.js` | Authoritative room: fixed-rate ticks, input clamping, arena simulation, capture-zone scoring, tick-duration measurement |
| `src/metrics.js` | Counters/gauges/histogram registry rendering Prometheus text format |
| `src/config.js` | Environment-variable configuration with validation |
| `src/logger.js` | Structured JSON-lines logging |

## Protocol (TCP, newline-delimited JSON)

First message must be auth; everything else gets `auth_required`.

| Client → server | Meaning |
|---|---|
| `{"type":"auth","token":"…","name":"alice","rating":1200}` | Auth stub (any token ≥ 4 chars — see Limitations). Replies `welcome` with `playerId`/`sessionId`. |
| `{"type":"ping"}` | Heartbeat. Replies `pong`. Any message refreshes the heartbeat; silence past the timeout disconnects. |
| `{"type":"presence"}` | Online players (capped list + count) and your friends' online status. |
| `{"type":"friend_add","name":"bob"}` / `friend_remove` | Manage friend list. You get `presence_update` pushes when a friend comes online/offline. |
| `{"type":"party_create"}` / `party_join` / `party_invite` / `party_leave` | Party formation. Members get `party_update` snapshots; invites push `party_invite`. |
| `{"type":"queue_join"}` / `queue_leave` | Enter matchmaking (solo, or as a party if you are the leader — parties are never split across teams). |
| `{"type":"input","dx":1,"dy":0.5}` | Movement input for your room; clamped server-side. |

| Server → client | Meaning |
|---|---|
| `welcome`, `pong`, `presence`, `friend_list`, `presence_update` | Session and social state |
| `party_update`, `party_invite`, `party_left` | Party state |
| `queue_update`, `match_found` | Matchmaking progress; `match_found` includes room, team, teammates/opponents, rating spread, wait time |
| `room_state` | Authoritative state at tick rate (default 20Hz): positions, scores, zone, time remaining |
| `match_end` | Final result with winner and team scores |
| `error` | `{code, message}` — e.g. `invalid_token`, `name_taken`, `party_full`, `heartbeat_timeout` |

## Matchmaking design

- Players queue as **units**: a solo player or a whole party. A unit is never
  split across teams, and a party larger than the team size is rejected.
- Selection is **anchored on the longest-waiting unit** so nobody starves.
  Candidates must fall inside a rating window that starts at
  `ARENA_RATING_BUCKET_WIDTH` (default 200) and **widens with the anchor's
  wait time** (+100/second by default) — the classic quality-vs-wait tradeoff.
- Among feasible combinations the matchmaker picks the one with the **minimum
  rating spread** that partitions into two full teams. The candidate pool is
  capped, so the search stays trivially cheap.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `ARENA_HOST` | `127.0.0.1` | Bind address |
| `ARENA_TCP_PORT` | `7777` | Game protocol port (`0` = ephemeral) |
| `ARENA_HTTP_PORT` | `8080` | HTTP port (`0` = ephemeral) |
| `ARENA_TICK_HZ` | `20` | Room tick rate |
| `ARENA_TEAM_SIZE` | `2` | Players per team (2 = 2v2) |
| `ARENA_ROOM_SECONDS` | `60` | Match duration |
| `ARENA_HEARTBEAT_TIMEOUT_MS` | `30000` | Silence before disconnect |
| `ARENA_RATING_BUCKET_WIDTH` | `200` | Initial matchmaking rating window |
| `ARENA_RATING_WINDOW_GROWTH` | `100` | Window growth per second waited |
| `ARENA_MATCHMAKING_INTERVAL_MS` | `100` | Matchmaking sweep interval |
| `ARENA_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

## Metrics

`GET /metrics` renders Prometheus text format, including:

- `arenacore_connections_current`, `arenacore_connections_total`,
  `arenacore_disconnections_total{reason}`
- `arenacore_queue_players`, `arenacore_parties_current`
- `arenacore_rooms_current`, `arenacore_matches_created_total`
- `arenacore_ticks_total`, `arenacore_tick_duration_ms` (histogram)
- `arenacore_messages_total{type}`, `arenacore_auth_total`

## Benchmark (measured, not estimated)

Measured 2026-12-29 with `node scripts/loadtest.js <clients> <ramp>` on a
4-vCPU Linux x64 VM (AMD EPYC 9D25 host), Node.js v24.22.1. The load
generator and the server ran on the **same box over loopback**, so these
numbers include client-side CPU contention and are a floor, not a ceiling.
Each client auths, queues, gets matched 2v2, then holds the connection
through 40 room-state frames (~2s of 20Hz ticks) before disconnecting.

| Clients | Matched | Errors | State frames received | Connect+auth p50 / p95 | Queue→match p50 / p95 | Wall time |
|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 1,000 | 0 | 40,000 | 23ms / 71ms | 3ms / 11ms | 2,984ms |
| 2,000 | 2,000 | 0 | 80,000 | 431ms / 1,075ms | 5ms / 107ms | 4,426ms |

Reading the 2,000-client row honestly: matchmaking itself stayed fast
(queue→match p50 5ms) and every client matched with zero errors, but
connect+auth latency rose sharply once 500 rooms were broadcasting
40,000 state frames/second into a load generator sharing the same 4 vCPUs.
That is the expected single-process saturation shape, and exactly what the
tick-duration histogram in `/metrics` is there to watch.

## Tests

```bash
node --test   # 12 tests: matchmaking, room simulation, full TCP integration
```

Integration tests cover auth rejection, presence/friends, party formation
with same-team guarantee, matchmaking into a ticking room, heartbeat
timeout, `/health`, `/metrics`, the demo page, and bot simulation.

## Design decisions

- **TCP NDJSON instead of WebSocket.** No framing code to get subtly wrong,
  trivially debuggable with `nc`, and close to how internal game services
  often talk. A browser client would need a WebSocket gateway in front —
  the demo page therefore observes via HTTP polling instead.
- **Single process, in-memory state.** Presence, parties, queue and rooms
  live in Maps. This keeps the core readable and the latency honest; it is
  also the main scaling limit (below).
- **Authoritative ticks, dumb clients.** Clients send inputs only; the room
  owns positions and scores, clamps input magnitude, and broadcasts state.
- **Metrics and structured logs from day one.** Tick duration is a histogram,
  not an average, because tail latency is what players feel.

## Limitations (honest list)

- **Auth is a stub.** Any token ≥ 4 characters is accepted; there is no
  account system, token signing, or TLS. Do not expose this to the internet
  as-is.
- **No persistence.** Restarting loses players, parties, queue and rooms.
  Ratings are client-supplied and never updated after a match.
- **Single node.** No clustering, no room migration, no reconnect/resume —
  a disconnect mid-match marks you offline in the room but the match plays on.
- **No anti-cheat beyond input clamping**, no lag compensation, no delta
  compression: full state is broadcast every tick.
- **Demo bots are simulations**, clearly labeled in the API response and UI;
  they exist so the demo page has something to show.

## License

MIT
