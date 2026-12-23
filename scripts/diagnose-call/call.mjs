import { attr, number } from "./rows.mjs";

export const clock = (ms) => new Date(ms).toISOString().slice(11, 19);
export const seconds = (ms) => Math.round(ms / 1000);
export const short = (hash) => (hash ?? "unknown").slice(0, 8);
/** A connection id is `<node incarnation>.<hex>`, so its tail tells two connections of one node apart. */
export const shortConnection = (connection) => (connection.length > 12 ? connection.slice(-8) : connection);

/** Rows named as proof: the ids of up to four, and how many rows there are. A step or finding cites them so a reader can open them. */
export function cite(rows) {
  const ids = rows.map((row) => row.id);
  return { ids: ids.length <= 4 ? ids : [ids[0], ids[1], ids.at(-2), ids.at(-1)], total: ids.length };
}

/**
 * When a client event happened. Its row's time is when the upload arrived, which for a tab in the background can be long after. The
 * events of one client (`source_id`; an older SDK names only its connection) share a clock, `elapsed_ms`, so the earliest
 * `time - elapsed_ms` of that client is where its clock started. A fact carries the server's time itself (`est_server_ms`). An event
 * with neither happened when its row says.
 */
function clientClock(rows) {
  const origin = new Map();
  const client = (row) => attr(row, "source_id") ?? row.connection;
  const started = (row) => (client(row) ? row.time - Number(attr(row, "elapsed_ms") ?? NaN) : NaN);
  for (const row of rows) if (Number.isFinite(started(row))) origin.set(client(row), Math.min(origin.get(client(row)) ?? Infinity, started(row)));
  return (row) => (Number.isFinite(started(row)) ? origin.get(client(row)) + number(row, "elapsed_ms") : (number(row, "est_server_ms") ?? row.time));
}

/**
 * The stats windows of every client, in the order they began. A sample measures the `window_ms` before it; one that does not say (an
 * older SDK) measured since the connection's sample before it.
 */
function samplesOf(rows, happenedAt) {
  const stats = rows.filter((row) => row.event === "sdk.call_stats" && row.connection);
  const ended = stats.map((row) => ({ row, participant: row.participant, connection: row.connection, end: happenedAt(row) })).sort((a, b) => a.end - b.end);
  const previous = new Map();
  return ended
    .map((sample) => {
      const windowMs = number(sample.row, "window_ms");
      const start = Number.isFinite(windowMs) ? sample.end - windowMs : (previous.get(sample.connection) ?? sample.end);
      previous.set(sample.connection, sample.end);
      return { ...sample, start };
    })
    .sort((a, b) => a.start - b.start);
}

/** Joins samples of one connection that follow each other into runs for which `match` holds. */
export function runsOf(samples, match) {
  const runs = [];
  for (const connection of new Set(samples.map((sample) => sample.connection))) {
    let run;
    for (const sample of samples.filter((candidate) => candidate.connection === connection)) {
      if (!match(sample.row)) {
        run = undefined;
      } else if (run && sample.start <= run.to + 2000) {
        run.to = sample.end;
        run.samples.push(sample);
      } else {
        run = { participant: sample.participant, connection, from: sample.start, to: sample.end, samples: [sample] };
        runs.push(run);
      }
    }
  }
  return runs;
}

/** What a close without an outcome meant, for lines written before the node named outcomes. */
const OUTCOME_OF_CAUSE = { never_connected: "never_connected", peer_failed: "dropped", negotiation_failed: "failed", node_shutdown: "interrupted" };

/**
 * How each session ended: the node's `sfu.session.closed` line while the store keeps it, and the durable row saved with the
 * Participant, which stays. Both say the same, so a session with both is one end that cites the line.
 */
function endsOf(rows) {
  const byConnection = new Map();
  for (const row of rows.filter((candidate) => (candidate.event === "sfu.session.closed" || candidate.event === "db.media_session") && candidate.connection)) {
    byConnection.set(row.connection, { ...byConnection.get(row.connection), [row.event === "db.media_session" ? "durable" : "logged"]: row });
  }
  return [...byConnection].map(([connection, { logged, durable }]) => {
    const row = logged ?? durable;
    return { connection, logged, durable, row, participant: row.participant, cause: attr(row, "cause"), outcome: attr(row, "outcome") ?? OUTCOME_OF_CAUSE[attr(row, "cause")] };
  });
}

/** What the rows of one Episode say, in the shape the rules and the timeline both read. */
export function buildCall(rows) {
  const happenedAt = clientClock(rows);
  const samples = samplesOf(rows, happenedAt);
  const byParticipant = new Map();
  for (const row of rows) {
    if (row.participant) byParticipant.set(row.participant, [...(byParticipant.get(row.participant) ?? []), row]);
  }
  const byConnection = Map.groupBy(
    rows.filter((row) => row.source === "sfu"),
    (row) => row.connection,
  );
  const database = (participant) => rows.find((row) => row.event === "db.participant" && row.participant === participant);
  return {
    rows,
    samples,
    happenedAt,
    participants: [...byParticipant.keys()],
    episode: rows.find((row) => row.event === "db.episode"),
    ends: endsOf(rows),
    rowsOf: (participant) => byParticipant.get(participant) ?? [],
    database,
    /** SFU node events of one connection id. */
    nodeEvents: (connection) => byConnection.get(connection) ?? [],
    /** When the Participant left: the database's `left_at`, else the first SFU session close of theirs. */
    departedAt(participant) {
      const left = attr(database(participant) ?? { attrs: {} }, "left_at");
      if (left) return Date.parse(left);
      return rows.find((row) => row.event === "sfu.session.closed" && row.participant === participant)?.time;
    },
    /** The provider the rows name, which says whose media plane logs should exist. */
    provider: rows.map((row) => attr(row, "provider")).find((value) => value === "chalk_sfu" || value === "cloudflare_sfu"),
  };
}

/**
 * Which media plane the Episode got and who chose it: the database's stored binding (`selected_by`) and the API's
 * `media_plane.selected` event, both absent on an Episode that predates them, so an absent plane is not a gap. With them, the changes
 * to a plane setting (the Space's, the Tenant's or the kill switch) made while the Episode lasted, from the durable
 * `media_plane_changes` rows. A live Episode keeps its binding, so a change names what later Episodes got.
 */
export function mediaPlane(call) {
  const selected = call.rows.filter((row) => row.event === "media_plane.selected");
  const proof = [call.episode, ...selected].filter((row) => row && (attr(row, "selected_by") ?? attr(row, "media_plane_selected_by")));
  const changes = call.rows.filter((row) => row.event === "db.media_plane_change");
  const first = proof[0];
  if (!first && changes.length === 0) return undefined;
  return { selectedBy: first && (attr(first, "selected_by") ?? attr(first, "media_plane_selected_by")), provider: first && (attr(first, "provider") ?? attr(first, "media_plane_provider")), proof, changes };
}

export const hiddenByViewer = (row) => number(row, "recv_hidden_videos") > 0;
