/**
 * The simulation's one scenario source. A scenario is written as a timeline of what happened in one Episode (seats made and left,
 * client telemetry, SFU node lines, API lines, Sync lines, durable outcomes, Recordings), and `build()` turns it into every store the
 * diagnosis reads, kept consistent with each other:
 *
 * - `logs`: the rows Axiom answers with, in the nested shape the API returns (`service.name`, `attributes`), for every service.
 * - `db`: the Postgres state: the Episode, its Tenant, each seat, each durable media session, journey event and Recording.
 * - `ledger`: the telemetry ledger's report: one client source per seat, holding every seq the scenario sent unless it says one was lost.
 *
 * engines.mjs reads these the way each engine's real reader does, so one scenario runs through `call`, `--live` and `sweep`.
 * Times are seconds from the scenario's start. Every id is invented and deterministic, so a scenario builds the same rows every time.
 */
import { participantHash } from "../rows.mjs";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const TENANT = "5e000000-0000-4000-8000-00000000000a";
const TENANT_NAME = "Sim School";
const SPACE = "5e000000-0000-4000-8000-00000000000b";

/** A uuid made of a fixed prefix and a counter, so every id is valid and stable. */
const uuid = (prefix, n) => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const iso = (ms) => new Date(ms).toISOString();

/**
 * Starts a scenario.
 * @param {{ name?: string, episode?: number, tenant?: string, tenantName?: string, start?: number, ended?: number | null, endReason?: string }} [options]
 *   `ended` is when the Episode ended in seconds, or null while it is open.
 */
export function scenario({ name = "scenario", episode = 1, tenant = TENANT, tenantName = TENANT_NAME, start = T0, ended = 600, endReason = "ended_by_participant" } = {}) {
  const episodeId = uuid("5e000001", episode);
  const at = (seconds) => start + seconds * 1000;
  const seats = [];
  const logs = [];
  const sessions = [];
  const journeys = [];
  const recordings = [];
  let rows = 0;
  const rowId = () => `sim-${episode}-${String((rows += 1)).padStart(5, "0")}`;
  const log = (service, seconds, attributes, extra = {}) => {
    const row = { _time: iso(at(seconds)), _rowId: rowId(), service: { name: service }, attributes: { tenant_id: tenant, episode_id: episodeId, ...attributes }, ...extra };
    logs.push(row);
    return row;
  };

  const api = {
    name,
    episodeId,
    tenant,
    at,
    /**
     * A seat the API made for a person. `person` groups seats of one person (their identity); `joined`/`left` are seconds or null.
     * @param {string} person
     * @param {{ at?: number, joined?: number | null, left?: number | null, reason?: string | null, role?: string, generation?: number, name?: string,
     *   metadata?: Record<string, unknown> | null, identityKind?: "user" | "agent", capabilities?: string[], connection?: string | null }} [options]
     */
    seat(person, { at: made = 0, joined = made + 2, left = ended, reason = left === null ? null : "left", role = "participant", generation = 1, name: display = person, metadata = null, identityKind = "user", capabilities = ["publishAudio", "publishVideo", "subscribe"], connection } = {}) {
      const n = seats.length + 1;
      // The first eight characters differ between seats, as real ids do, so a short id names one seat.
      const participant = uuid((0x5e000000 + episode * 0x100 + n).toString(16), n);
      const seat = {
        person,
        index: n,
        participant,
        hash: participantHash(participant),
        name: display,
        role,
        generation,
        metadata,
        identity: { id: uuid("5e0000ee", person.split("").reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7) % 0xffffff), kind: identityKind, name: display },
        capabilities,
        connection: connection === undefined ? `3a47f23d.${(0xc000 + n).toString(16)}${episode}` : connection,
        source: uuid("5e00005c", episode * 0x1000 + n),
        made,
        joined,
        left,
        reason,
        seq: 0,
        lost: new Set(),
        rejected: new Set(),
      };
      seats.push(seat);
      return seat;
    },
    /**
     * One client telemetry event of a seat, as the API logs a relayed `sdk.telemetry` row. `received` is when the upload arrived
     * (seconds, the row's `_time`); the client's own clock is `elapsed_ms` from the seat's page load.
     */
    client(seat, seconds, type, fields = {}, { received = seconds + 1, lost = false } = {}) {
      const seq = seat.seq;
      seat.seq += 1;
      if (lost) {
        seat.lost.add(seq);
        return undefined;
      }
      return log(
        "chalk-api",
        received,
        {
          event: "sdk.telemetry",
          type,
          seq,
          event_id: uuid("5e00e7e7", episode * 0x1000000 + seat.index * 0x10000 + seq),
          source_id: seat.source,
          batch_id: `b-${seat.source.slice(-4)}-${seq}`,
          participant_id_hash: seat.hash,
          received_at: iso(at(received)),
          elapsed_ms: Math.round((seconds - seat.made) * 1000),
          state: "live",
          client_family: "Chrome",
          client_os: "macOS",
          country: "PK",
          ...fields,
        },
        {},
      );
    },
    /**
     * One kernel record of a seat's client (an `obs.fact` such as `client.call_ended`), as the API relays it: the record's own name,
     * event id, seq and server-estimated time, under the seat's telemetry source.
     */
    record(seat, seconds, recordName, fields = {}, { received = seconds + 1 } = {}) {
      const seq = seat.seq;
      seat.seq += 1;
      return log("chalk-api", received, {
        kind: "fact",
        name: recordName,
        seq,
        event_id: uuid("5e00e7e7", episode * 0x1000000 + seat.index * 0x10000 + seq),
        source_id: seat.source,
        participant_id: seat.participant,
        generation: seat.generation,
        est_server_ms: at(seconds),
        clock_err_ms: 40,
        ...fields,
      });
    },
    /** An upload the API refused for a seat (`participant_gone` once the seat left). */
    rejected(seat, seconds, reason, type = "call_stats") {
      const seq = seat.seq;
      seat.seq += 1;
      seat.rejected.add(seq);
      return log("chalk-api", seconds, { event: "sdk.telemetry.rejected", reason, type, seq, source_id: seat.source, participant_id_hash: seat.hash });
    },
    /** `call_stats` every 10 s from `from` to `to` (seconds), each window's fields from `fields(second)`. */
    stats(seat, from, to, fields) {
      for (let second = from; second < to; second += 10) {
        const extra = fields(second);
        if (extra === null) continue;
        api.client(seat, second + 10, "call_stats", { connection_id: seat.connection, provider_session_id: seat.connection, window_ms: 10_000, rtt_ms: 40, recv_loss_pct: 0, connection_type: "udp", local_candidate_type: "host", ...extra });
      }
    },
    /** An SFU node line. The node logs the raw Participant id and its own connection id. */
    sfu(seconds, event, seat, fields = {}) {
      return log("chalk-sfu", seconds, { event, ...(seat ? { participant_id: seat.participant, connection_id: seat.connection, generation: seat.generation } : {}), session_kind: "participant", node_incarnation: "3a47f23d", ...fields });
    },
    /** An API line. The API logs the Participant's hash. */
    api(seconds, event, seat, fields = {}) {
      return log("chalk-api", seconds, { event, ...(seat ? { participant_id_hash: seat.hash } : {}), ...fields });
    },
    /** A Sync line. */
    sync(seconds, name, seat, fields = {}) {
      return log("chalk-sync", seconds, { event: name, name, ...(seat ? { participant_id_hash: seat.hash } : {}), ...fields });
    },
    /** One kernel record of a seat's Sync socket (`sync.socket.closed`). Sync writes it with its own name and no `event`. */
    socket(seat, seconds, recordName, fields = {}) {
      return log("chalk-sync", seconds, { kind: "fact", name: recordName, participant_id: seat.participant, generation: seat.generation, est_server_ms: at(seconds), ...fields });
    },
    /** A recorder line. */
    recorder(seconds, event, fields = {}) {
      return log("chalk-recorder", seconds, { event, ...fields });
    },
    /** The durable outcome of a media session, saved with the Participant (`participant_media_sessions`). */
    session(seat, seconds, { outcome = "left", cause = "left", connected = true, lifetime_ms, connect_ms = 400, disconnects = 0, outage_ms = 0, connection = seat.connection } = {}) {
      sessions.push({ seat, at: seconds, connection, outcome, cause, connected, lifetime_ms: lifetime_ms ?? Math.round((seconds - (seat.joined ?? seat.made)) * 1000), connect_ms, disconnects, outage_ms });
    },
    /** A participant lifecycle ledger entry (`observability_journey_events`). */
    journey(seat, seconds, journeyName, fields = {}) {
      journeys.push({ seat, at: seconds, name: journeyName, fields });
    },
    /** A Recording of the Episode with its pipeline and jobs. */
    recording({ status = "completed", failure_code = null, pipeline_state = "completed", render_mode = "automatic", jobs = [], at: made = 1 } = {}) {
      const recording = { id: uuid("5e0000cc", episode * 0x100 + recordings.length + 1), status, failure_code, pipeline_state, render_mode, jobs, made };
      recordings.push(recording);
      return recording;
    },
    /** Every store, consistent with the timeline. */
    build() {
      const endedAt = ended === null ? null : iso(at(ended));
      const seatTimes = (seat) => ({ created_at: iso(at(seat.made)), joined_at: seat.joined === null ? null : iso(at(seat.joined)), left_at: seat.left === null ? null : iso(at(seat.left)) });
      const db = {
        tenant: { id: tenant, name: tenantName },
        episode: { id: episodeId, tenant, space: SPACE, created_at: iso(at(-5)), started_at: iso(at(0)), ended_at: endedAt, end_reason: ended === null ? null : endReason, status: ended === null ? "active" : "ended" },
        seats: seats.map((seat) => ({ ...seat, ...seatTimes(seat) })),
        sessions: sessions.map((one) => ({ ...one, ended_at: iso(at(one.at)) })),
        journeys: journeys.map((one) => ({ ...one, occurred_at: iso(at(one.at)) })),
        recordings: recordings.map((one) => ({ ...one, created_at: iso(at(one.made)) })),
      };
      const ledger = {
        tenant_id: tenant,
        episode_id: episodeId,
        sources: seats
          .filter((seat) => seat.seq > 0)
          .map((seat) => {
            const stored = [];
            for (let seq = 0; seq < seat.seq; seq += 1) {
              if (seat.lost.has(seq) || seat.rejected.has(seq)) continue;
              const last = stored.at(-1);
              if (last && last.to === seq) last.to = seq + 1;
              else stored.push({ from: seq, to: seq + 1 });
            }
            const gaps = [...seat.lost].map((seq) => ({ source_id: seat.source, from_seq: seq, to_seq: seq + 1, cause: "missing", status: "final" }));
            return {
              source_id: seat.source,
              watermark: { tenant_id: tenant, participants: [seat.participant], episodes: [episodeId], next_seq: seat.seq, end: seat.left === null ? null : "closed", stored, rejected: [...seat.rejected].map((seq) => ({ from: seq, to: seq + 1 })) },
              gaps,
            };
          }),
      };
      return { name, episodeId, tenant, start, ended: ended === null ? null : at(ended), logs: logs.map((row) => structuredClone(row)), db, ledger };
    },
  };
  return api;
}

/** The media a seat sends and receives while it is in the call: healthy audio and video every 10 s. */
export const HEALTHY = Object.freeze({ send_bitrate_kbps: 1500, recv_bitrate_kbps: 1400, recv_height: 720, available_incoming_kbps: 6000, audio_energy: 0.2, recv_audio_energy: 0.2 });

/**
 * A healthy call of the named people: each seat joins, registers a media session, publishes, sends and receives healthy stats until it
 * leaves, and ends with a clean session close and its durable outcome. Returns the seats by person, and the scenario for more faults.
 * @param {string[]} people
 * @param {Parameters<typeof scenario>[0] & { seat?: Record<string, Parameters<ReturnType<typeof scenario>["seat"]>[1]>, media?: Record<string, (second: number) => Record<string, unknown> | null> }} [options]
 */
export function healthyCall(people = ["host", "guest"], { seat: seatOptions = {}, media = {}, ...options } = {}) {
  const s = scenario(options);
  const seats = Object.fromEntries(people.map((person, index) => [person, s.seat(person, { at: index, role: index === 0 ? "host" : "participant", ...seatOptions[person] })]));
  for (const seat of Object.values(seats)) settle(s, seat, media[seat.person]);
  return { s, seats };
}

/**
 * A seat's healthy life after it was made: join telemetry, its media session, stats and a clean close. `until` ends the first media
 * session early (with the `close` outcome) for a scenario that reconnects the seat with `resume`.
 */
export function settle(s, seat, media = () => HEALTHY, { publishes = true, until = seat.left, close = { outcome: "left", cause: "left" } } = {}) {
  if (seat.joined === null) return;
  s.client(seat, seat.joined - 1, "state_changed", { state: "joining" });
  s.sync(seat.joined - 0.5, "sync.websocket.authenticated", seat);
  s.client(seat, seat.joined, "state_changed", { state: "live" });
  s.api(seat.joined, "participant.joined", seat);
  connect(s, seat, seat.joined, until ?? 600, media, { publishes, close: until === null ? null : close });
  if (seat.left !== null) {
    s.client(seat, seat.left - 0.2, "state_changed", { state: "leaving" });
    s.record(seat, seat.left - 0.1, "client.call_ended", { end_reason: "left", client_session_id: `cs-${seat.source.slice(-6)}` });
  }
}

/** The seat's media again on a new connection from `at`, after `settle` ended its first one early. */
export function resume(s, seat, at, connection, media = () => HEALTHY, { publishes = true } = {}) {
  seat.connection = connection;
  connect(s, seat, at, seat.left ?? 600, media, { publishes, close: seat.left === null ? null : { outcome: "left", cause: "left" } });
}

/** One media session of a seat: registered, connected, publishing, measured every 10 s, and closed with its durable outcome. */
function connect(s, seat, from, to, media, { publishes, close }) {
  s.sfu(from, "sfu.session.registered", seat);
  s.sfu(from + 0.4, "sfu.ice.state", seat, { state: "connected" });
  if (publishes) {
    s.sfu(from + 0.5, "sfu.publication.started", seat, { source: "microphone", media_kind: "audio" });
    for (let second = from + 10, packets = 0; second <= to; second += 10)
      s.sfu(second, "sfu.media.ingress", seat, { source: "microphone", media_kind: "audio", mid: "0", packets: (packets += media(second - 10)?.send_bitrate_kbps === 0 ? 0 : 500), bytes: packets * 80, lost: 0, repaired: 0, jitter_ms: 4, bitrate_bps: 32_000, held: false, final: second + 10 > to });
  }
  s.stats(seat, from, to, (second) => media(second));
  if (close === null) return;
  const lifetime_ms = Math.round((to - from) * 1000);
  s.sfu(to, "sfu.session.closed", seat, { connected: true, lifetime_ms, connect_ms: 400, disconnects: 0, outage_ms: 0, ...close });
  s.session(seat, to, { lifetime_ms, ...close });
}
