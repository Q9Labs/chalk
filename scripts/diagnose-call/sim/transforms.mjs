/**
 * Metamorphic transforms of a built scenario: each changes how the rows arrive and none changes what happened, so every engine's
 * verdict must stay the same.
 */
import { scenario, settle } from "./timeline.mjs";

/** A small deterministic generator, so a shuffle is the same on every run. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const withLogs = (built, logs) => ({ ...built, logs });

/** The rows in another order, as Axiom returns them in no order. */
export function shuffled(built, seed = 7) {
  const next = random(seed);
  const logs = built.logs.map((row) => structuredClone(row));
  for (let at = logs.length - 1; at > 0; at -= 1) {
    const other = Math.floor(next() * (at + 1));
    [logs[at], logs[other]] = [logs[other], logs[at]];
  }
  return withLogs(built, logs);
}

/**
 * Every row twice: once as the same row read by two overlapping queries (same row id), and every client upload once more as the
 * outbox replays it (a new row id, the same source and seq).
 */
export function duplicated(built) {
  const replays = built.logs.filter((row) => row.attributes?.event === "sdk.telemetry").map((row) => ({ ...structuredClone(row), _rowId: `${row._rowId}-replay` }));
  return withLogs(built, [...built.logs, ...built.logs.map((row) => structuredClone(row)), ...replays]);
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/u;
const TIME_FIELDS = new Set(["est_server_ms"]);

/** Every absolute time moved by `delta` ms; times relative to the client's own clock (`elapsed_ms`) stay. */
export function shifted(built, delta) {
  const move = (value, key) => {
    if (typeof value === "string" && ISO.test(value)) return new Date(Date.parse(value) + delta).toISOString();
    if (typeof value === "number" && TIME_FIELDS.has(key)) return value + delta;
    if (Array.isArray(value)) return value.map((one) => move(one, key));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, move(child, name)]));
    return value;
  };
  const db = move(built.db);
  // The scenario's seats are shared objects that keep their person and hash, which do not move.
  db.seats = built.db.seats.map((seat, index) => ({ ...seat, ...db.seats[index], hash: seat.hash, person: seat.person }));
  for (const key of ["sessions", "journeys"]) db[key] = built.db[key].map((one, index) => ({ ...one, ...db[key][index], seat: one.seat }));
  return { ...built, start: built.start + delta, ended: built.ended === null ? null : built.ended + delta, logs: move(built.logs), db };
}

/** The same rows with a journey and trace id that `ids` names on every row that has none, so another Episode can share them. */
export function sharingIds(built, ids = { journey_id: "jr-shared-0001", trace_id: "tr-shared-0001" }) {
  return withLogs(
    built,
    built.logs.map((row) => ({ ...structuredClone(row), attributes: { ...ids, ...row.attributes } })),
  );
}

/** Another Episode of the same Tenant whose call went badly: a join that failed and a viewer who heard nothing. */
export function foreignEpisode() {
  const s = scenario({ episode: 9 });
  const host = s.seat("other-host", { role: "host" });
  settle(s, host);
  settle(s, s.seat("other-guest", { at: 1 }), () => ({ send_bitrate_kbps: 0, recv_bitrate_kbps: 0 }));
  const late = s.seat("other-late", { at: 30, joined: null, left: 50 });
  s.client(late, 31, "connection_failed", { state: "joining", code: "media_start_failed" });
  s.sfu(40, "sfu.session.closed", late, { outcome: "never_connected", cause: "never_connected", connected: false, lifetime_ms: 9000 });
  return sharingIds(s.build());
}

/** Which rows each source is, the way the call engine names sources. */
export const SOURCES_OF = {
  client: (row) => String(row.attributes?.event ?? "").startsWith("sdk.") || String(row.attributes?.name ?? "").startsWith("client."),
  api: (row) => row.service?.name === "chalk-api" && !SOURCES_OF.client(row),
  sfu: (row) => row.service?.name === "chalk-sfu",
  sync: (row) => row.service?.name === "chalk-sync",
};

/** The scenario without one source's log rows. */
export const without = (built, source) =>
  withLogs(
    built,
    built.logs.filter((row) => !SOURCES_OF[source](row)),
  );
