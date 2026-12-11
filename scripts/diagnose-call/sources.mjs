import { axiom, chunks, quote, withFields } from "./axiom.mjs";
import { readDatabase } from "./database.mjs";
import { attr, normalizeRow } from "./rows.mjs";

const DEADLINE_MS = 40_000;
const DAY_MS = 86_400_000;
/** Sync's spans are in the production trace dataset; `CHALK_TRACE_DATASET` names another one. */
const DEFAULT_TRACE_DATASET = "chalk-prod-traces";
/** The node's media stats: ten-second rows for every track, so they are asked for apart from the call events and cannot crowd them out of a query's row cap. */
const MEDIA_STATS = `['attributes.event'] startswith 'sfu.media.'`;
const CALL_EVENTS = ["http.failure"];
const CALL_EVENT_PREFIXES = ["sdk.", "media.", "sfu.", "sync.", "participant."];

function callEventFilter() {
  const prefixes = CALL_EVENT_PREFIXES.map((prefix) => `['attributes.event'] startswith '${prefix}'`);
  const exact = CALL_EVENTS.map((event) => `['attributes.event'] == '${event}'`);
  return [...prefixes, ...exact].join(" or ");
}

/**
 * The span of time that holds the Episode. Axiom is asked only for this span, so a query scans an hour or two of the dataset
 * and not two weeks of it. Without the database there is no Episode time, so the whole read window is scanned.
 */
function episodeWindow(dbRows, read) {
  const episode = dbRows.find((row) => row.event === "db.episode");
  if (!episode) return read;
  const started = Date.parse(episode._time);
  const ended = episode.ended_at ? Date.parse(episode.ended_at) : read.end;
  return { start: Math.max(read.start, started - 10 * 60_000), end: Math.min(read.end, ended + 60 * 60_000) };
}

/**
 * Reads every source for one Episode: the database first (it names the Episode's span and each Participant's connection id, and its
 * durable tables outlive Axiom), then Axiom by the Episode id, then by the connection, journey and trace ids those rows name, then a probe
 * for call events that name no id at all. An Episode older than Axiom's retention is read from the database alone, and says so. The probe only counts rows that cannot be joined; it never joins by time. One deadline covers every request
 * and the database read. A source that fails, is not configured, or is cut off by a cap is a gap in `gaps`, never a silent omission.
 * `logs` is the span the log rows cover in full, or null when they cover none of it (past retention, a failed or capped read), so a
 * rule that reads an absence of rows as a fact knows whether it may.
 */
export async function readSources({ episodeId, env, fetchImpl = fetch, now = Date.now(), deadlineMs = DEADLINE_MS, databaseDays, axiomDays, readDb = readDatabase }) {
  const gaps = [];
  const signal = AbortSignal.timeout(deadlineMs);
  const tolerate = async (label, source, work, empty) => {
    try {
      return await work();
    } catch (error) {
      gaps.push({ source, blocks: true, what: `${label} could not be read (${signal.aborted ? `the ${deadlineMs / 1000} s deadline passed` : error.message.slice(0, 200)}), so the diagnosis leaves it out` });
      return empty;
    }
  };
  const token = env.AXIOM_TOKEN;
  const logs = env.CHALK_LOG_DATASET;
  const traces = env.CHALK_TRACE_DATASET || DEFAULT_TRACE_DATASET;
  if (!token || !logs) throw new Error("AXIOM_TOKEN and CHALK_LOG_DATASET are required");
  const read = { start: now - databaseDays * DAY_MS, end: now };
  const axiomStart = now - axiomDays * DAY_MS;

  const db = await tolerate("The database", "db", () => readDb({ url: env.CHALK_DATABASE_URL, episodeId, since: read.start, signal }), { rows: [], gaps: [] });
  gaps.push(...db.gaps);
  const dbRows = db.rows.map((row) => normalizeRow(row, "db"));
  const whole = episodeWindow(db.rows, read);
  if (whole.end < axiomStart) {
    gaps.push({ source: "axiom", blocks: false, what: `the Episode ended before ${new Date(axiomStart).toISOString().slice(0, 10)}, past the ${axiomDays} days Axiom keeps, so only the database was read: the client, API, node, Sync and recorder rows are gone` });
    return { rows: dedupe(dbRows), gaps, logs: null };
  }
  const span = { start: Math.max(whole.start, axiomStart), end: whole.end };
  if (span.start > whole.start && db.rows.some((row) => row.event === "db.episode")) gaps.push({ source: "axiom", blocks: false, what: `the Episode began before ${new Date(axiomStart).toISOString().slice(0, 10)}, past the ${axiomDays} days Axiom keeps, so its first part was not read from Axiom` });

  const scope = { token, org: env.AXIOM_ORG_ID, signal, ...span };
  // Fields a dataset has refused, kept for the run so each is found missing once, not once per query and per chunk of ids.
  const refusedFields = new Map();
  const reportAbsent = (absent) => gaps.push({ source: "axiom", blocks: false, what: `the dataset has no ${absent} field yet, so rows could not be reached through it` });
  const absentFrom = (dataset) => refusedFields.get(dataset) ?? refusedFields.set(dataset, new Set()).get(dataset);
  const ask =
    (dataset, window = {}) =>
    (apl) =>
      axiom({ ...scope, ...window, dataset, apl }, fetchImpl);
  const note = (label, result) => {
    if (result.truncated) gaps.push({ source: "axiom", blocks: true, what: `${label} returned its row cap, so older rows may be missing` });
    return result.rows;
  };

  const [logRows, statRows, syncRows] = await Promise.all([
    tolerate("The log dataset", "axiom", async () => note("The query by Episode id", await ask(logs)(`where ['attributes.episode_id'] == ${quote(episodeId)} and not (${MEDIA_STATS})`)), []),
    tolerate("The node's media stats", "sfu", async () => note("The query for the node's media stats", await ask(logs)(`where ['attributes.episode_id'] == ${quote(episodeId)} and ${MEDIA_STATS}`)), []),
    tolerate("The trace dataset", "sync", async () => note("The Sync span query", await ask(traces)(`search ${JSON.stringify(episodeId)}`)), []),
  ]);

  const first = [...logRows, ...statRows]
    .map((row) => normalizeRow(row))
    .concat(
      syncRows.map((row) => normalizeRow(row, "sync")),
      dbRows,
    );
  const ids = (pick) => [...new Set(first.flatMap(pick).filter(Boolean))];
  const connections = ids((row) => [row.connection]);
  const links = ids((row) => [row.journey, row.trace]);

  let second = [];
  const reachedBy = (label, fields, list, only = `not (${MEDIA_STATS})`) =>
    tolerate(
      label,
      "axiom",
      async () => {
        const found = [];
        for (const part of chunks(list)) {
          const clauses = (present) => fields.filter(([name]) => present.has(name)).map(([name]) => `['attributes.${name}'] in (${part.map(quote).join(", ")})`);
          const result = await withFields(
            fields.map(([name]) => name),
            (present) => (clauses(present).length > 0 ? `where (${clauses(present).join(" or ")}) and ${only}` : "where false"),
            ask(logs),
            reportAbsent,
            absentFrom(logs),
          );
          found.push(...note(label, result));
        }
        return found;
      },
      [],
    );
  second = second.concat((await reachedBy("The rows named by connection ids", [["connection_id"], ["provider_session_id"]], connections)).map((row) => normalizeRow(row)));
  second = second.concat((await reachedBy("The rows named by journey ids", [["journey_id"]], links)).map((row) => normalizeRow(row)));
  second = second.concat((await reachedBy("The node's media stats named by connection ids", [["connection_id"]], connections, MEDIA_STATS)).map((row) => normalizeRow(row)));
  if (links.length > 0) {
    const spans = await tolerate(
      "The spans named by the trace ids",
      "sync",
      async () => {
        const found = [];
        for (const part of chunks(links)) found.push(...note("The Sync span query by trace id", await ask(traces)(`where ['trace_id'] in (${part.map(quote).join(", ")})`)));
        return found;
      },
      [],
    );
    second = second.concat(spans.map((row) => normalizeRow(row, "sync")));
  }

  // Folds and concat, not spreads: an Episode's rows can outnumber the arguments one call may take.
  const times = [...first, ...second].map((row) => row.time).filter(Number.isFinite);
  const window = times.reduce((span, time) => ({ start: Math.min(span.start, time - 60_000), end: Math.max(span.end, time + 60_000) }), { start: Infinity, end: -Infinity });
  const noIds = (present) =>
    ["episode_id", "connection_id", "provider_session_id", "journey_id"]
      .filter((name) => present.has(name))
      .map((name) => ` and isempty(tostring(['attributes.${name}']))`)
      .join("");
  const probe =
    times.length === 0
      ? []
      : await tolerate(
          "The probe for call events that name no id",
          "axiom",
          async () => note("The probe for call events that name no id", await withFields(["episode_id", "connection_id", "provider_session_id", "journey_id"], (present) => `where (${callEventFilter()})${noIds(present)}`, ask(logs, window), reportAbsent, absentFrom(logs))),
          [],
        );

  // The client and node rows cover the span only when the log dataset answered in full; a failed or capped read covers nothing.
  const covered = gaps.some((gap) => gap.blocks && (gap.source === "axiom" || gap.source === "sfu")) ? null : { from_ms: span.start, to_ms: span.end };
  return { rows: dedupe([...first, ...second, ...probe.map((row) => normalizeRow(row))]), gaps, logs: covered };
}

/** One copy of each row: a row read twice by two queries counts once, and so does a client upload replayed under the same source and seq. */
export function dedupe(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const tenant = attr(row, "tenant_id");
    const source = attr(row, "source_id");
    const seq = attr(row, "seq");
    const key = row.source === "client" && tenant && source && Number.isInteger(seq) ? JSON.stringify([tenant, source, seq]) : row.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
