// @ts-check
// fallow-ignore-file complexity -- the rules branch on every kind of evidence; diagnose-call.test.mjs covers each branch, which the CRAP estimate cannot see.
/**
 * The row adapter: telemetry rows (registry envelope plus event fields, as Axiom returns them) to the kernel's observations, and the
 * one way a symptom's fixture is judged. The registry says which events witness which fact (an area file's `facts`), so this file
 * holds no per-symptom mapping: a slice that declares a fact and its events gets its rows read here.
 *
 * A row names its registry event one way: a kernel row (the Go, SFU and Sync kernels' `send`, and the API's row of a client
 * kernel's record) carries its record `kind` and the event in `name`. A row an older emitter still writes is read only through
 * its event's `legacy.match` in the registry, such as an `sdk.telemetry` row of type `call_ended` from an SDK release before the
 * client kernel. `eventOf` is the one place a row's event is read, for fixtures and live rows alike.
 *
 * A row becomes one observation per fact whose events list it. A row that can't be placed is dropped and returned with the reason,
 * never guessed: no `event_id` means it can't be cited, and no `est_server_ms` means its time is unknown, so the subject it would
 * have witnessed stays unchecked. One kind of legacy row places itself another way: a server's log line (`legacy.log_line`, such
 * as the SFU's `sfu.publication.held`) carries neither, so it is cited by its Axiom `_rowId` and timed by its `_time`, which is the
 * server's own clock when it wrote the line. A client's legacy row is never timed by `_time`, because that is when the API received
 * it. One that `legacy.received` marks (a client's `sdk.telemetry` diagnostic) keeps its own `event_id` and is placed by the receipt:
 * the API received it at `received_at`, so it happened by then. Its outbox can hold it offline for any time, so the client's own
 * `elapsed_ms` bounds nothing on the server's clock; the only sure lower bound is the start of the item it names (`earliest_ms`), whose
 * seat token the upload authenticated with. Without one it is not placed. Within one page load, its `seq` orders it against the
 * page load's other records. `placedRows` is this placement on its own, so a live watermark reads the same times the facts do.
 */
import { readFileSync } from "node:fs";
import { FACTS, RECORD_KINDS, SOURCE_TABLE } from "./facts.mjs";
import { observation, origin } from "./evidence.mjs";
import { openBundle } from "./bundle.mjs";
import { ITEM, profileFor, seatKey, sessionKey } from "./profile.mjs";
import { judge, rulesVersion } from "./verdict.mjs";

/** @typedef {import("./evidence.mjs").Observation} Observation */
/** @typedef {import("./evidence.mjs").Watermark} Watermark */
/** @typedef {import("./profile.mjs").Declaration} Declaration */
/** @typedef {import("./profile.mjs").CheckDef} CheckDef */
/** @typedef {import("./verdict.mjs").Verdict} Verdict */
/** @typedef {Readonly<Record<string, unknown>>} Row */
/** @typedef {{ description: string, asof_ms: number, declaration: Declaration, rows: Row[], watermarks?: Watermark[] }} Fixture */

/** Envelope ids, and the subject key each one sets. */
const SUBJECT_FIELDS = /** @type {const} */ ([
  ["episode_id", "episode"],
  ["participant_id", "participant"],
  ["generation", "generation"],
  ["media_connection_id", "connection"],
  ["client_session_id", "attempt"],
  ["job_id", "job"],
  ["space_id", "space"],
  ["tenant_id", "tenant"],
  ["env", "environment"],
]);
/** Fields that place or name a row rather than describe what it measured. */
const NOT_VALUES = new Set([...SUBJECT_FIELDS.map(([field]) => field), "event", "kind", "name", "event_id", "est_server_ms", "clock_err_ms", "clock_state", "duration_ms", "decision_id", "_rowId", "_time", "_sysTime", "service", "body", "received_at", "participant_id_hash", "placed_by"]);

/** @type {ReadonlyMap<string, readonly { fact: string, source: string, claim: string, failure_claims: readonly string[] }[]>} */
const BY_EVENT = (() => {
  /** @type {Map<string, { fact: string, source: string, claim: string, failure_claims: readonly string[] }[]>} */
  const map = new Map();
  for (const [fact, def] of Object.entries(FACTS)) {
    for (const event of def.events) map.set(event.event, [...(map.get(event.event) ?? []), { fact, source: event.source, claim: event.claim, failure_claims: event.failure_claims ?? [] }]);
  }
  return map;
})();

const registry = JSON.parse(readFileSync(new URL("../../../observability/generated/registry.json", import.meta.url), "utf8"));
/**
 * The older names each registry field is still written under (`connection_id` for `media_connection_id`, from the API's request rows
 * and the SFU), so a row under the older name joins on the same subject as a kernel row. The registry's `legacy_names` are the one list.
 */
const LEGACY_NAMES = new Map(registry.fields.flatMap((/** @type {{ name: string, legacy_names?: string[] }} */ field) => (field.legacy_names ? [[field.name, field.legacy_names]] : [])));
/** A subject field's value under its registry name, else under an older name. @param {Row} row @param {string} field */
const subjectValue = (row, field) => [field, ...(LEGACY_NAMES.get(field) ?? [])].map((name) => row[name]).find((value) => typeof value === "string" || typeof value === "number");
for (const [field] of SUBJECT_FIELDS) for (const name of LEGACY_NAMES.get(field) ?? []) NOT_VALUES.add(name);
/** Registry events an older emitter still writes under another shape, with the fields and values that pick its rows out. */
const LEGACY = registry.events.flatMap((/** @type {{ name: string, legacy?: { match?: Record<string, string> } }} */ event) => (event.legacy?.match ? [{ name: event.name, match: Object.entries(event.legacy.match) }] : []));
/** Registry events whose legacy rows are a client's diagnostics, placed by when the API received them. */
const RECEIVED = new Set(registry.events.filter((/** @type {{ side: string, legacy?: { received?: boolean } }} */ event) => event.side === "client" && event.legacy?.received === true).map((/** @type {{ name: string }} */ event) => event.name));
/** Registry events whose legacy rows are a server's log lines, placed by their Axiom row. */
const LOG_LINES = new Set(registry.events.filter((/** @type {{ side: string, legacy?: { log_line?: boolean } }} */ event) => event.side === "server" && event.legacy?.log_line === true).map((/** @type {{ name: string }} */ event) => event.name));

/**
 * The registry event a row records: `name` on a kernel row of a registry record kind, else the event whose legacy match the row
 * fits, else none.
 * @param {Row} row
 * @returns {string | undefined}
 */
export function eventOf(row) {
  if (typeof row.name === "string" && RECORD_KINDS.includes(String(row.kind))) return row.name;
  return LEGACY.find((entry) => entry.match.every(([field, value]) => row[field] === value))?.name;
}

/** @param {string} eventId */
const rowQuery = (eventId) => `axiom <api-log-dataset> | search ${JSON.stringify(eventId)}`;
/** @param {string} rowId */
const lineQuery = (rowId) => `axiom <api-log-dataset> | where _rowId == ${JSON.stringify(rowId)}`;

/**
 * A server log line of a `log_line` event, placed by its Axiom row: cited by `_rowId`, timed by `_time`. Any other row is returned
 * as it is. A line that already carries `event_id` and `est_server_ms` (a kernel row) keeps them.
 * @param {Row} row
 * @param {string} event
 * @param {number | undefined} earliest_ms the lower bound of a received client diagnostic (placeReceived)
 * @returns {{ row: Row, query: (id: string) => string }}
 */
function placeLine(row, event, earliest_ms) {
  if (RECEIVED.has(event) && typeof row.est_server_ms !== "number") return { row: placeReceived(row, earliest_ms), query: rowQuery };
  if (!LOG_LINES.has(event) || typeof row.event_id === "string") return { row, query: rowQuery };
  const at = typeof row._time === "string" ? Date.parse(row._time) : Number.NaN;
  return { row: { ...row, ...(typeof row._rowId === "string" ? { event_id: row._rowId } : {}), ...(Number.isFinite(at) && typeof row.est_server_ms !== "number" ? { est_server_ms: at } : {}) }, query: lineQuery };
}

/** Marks a row placed by its receipt: its window says where it may lie, not that its source was running then (live/watermarks.mjs). */
export const RECEIPT = "receipt";

/**
 * A client's legacy diagnostic, placed between `earliest_ms` and when the API received it. Its `duration_ms` is how long the diagnosed
 * thing took, not the row's window, so it goes.
 * @param {Row} row
 * @param {number | undefined} earliest_ms
 * @returns {Row}
 */
function placeReceived(row, earliest_ms) {
  const received = Date.parse(String(row.received_at ?? row._time ?? ""));
  if (!Number.isFinite(received) || earliest_ms === undefined || !Number.isFinite(earliest_ms) || earliest_ms > received) return row;
  const { duration_ms: _duration, ...rest } = row;
  return { ...rest, est_server_ms: (earliest_ms + received) / 2, clock_err_ms: (received - earliest_ms) / 2, placed_by: RECEIPT };
}

/**
 * Each row with received client diagnostics placed as the adapter places them, so a watermark reads the times the facts do. A server
 * log line stays as it is: the adapter places it itself and cites it by its Axiom `_rowId`, which a pre-placed line would lose.
 * @param {readonly Row[]} rows
 * @param {{ earliest_ms?: number }} [bounds] the start of the item the rows are about, the lower bound of a received row
 * @returns {Row[]}
 */
export function placedRows(rows, { earliest_ms } = {}) {
  return rows.map((row) => {
    const event = eventOf(row);
    return event !== undefined && RECEIVED.has(event) && typeof row.est_server_ms !== "number" ? placeReceived(row, earliest_ms) : row;
  });
}

/**
 * The sources a row witnesses for, from the registry: an empty list means no fact reads it.
 * @param {Row} row
 * @returns {string[]}
 */
export function rowSources(row) {
  const event = eventOf(row);
  const witnessed = event === undefined ? undefined : BY_EVENT.get(event);
  return [...new Set((witnessed ?? []).map((entry) => entry.source))];
}

/**
 * @param {readonly Row[]} rows
 * @param {{ earliest_ms?: number }} [bounds] as for placedRows
 * @returns {{ observations: Readonly<Observation>[], dropped: { index: number, event: unknown, why: string }[] }}
 */
export function observationsFromRows(rows, { earliest_ms } = {}) {
  /** @type {Readonly<Observation>[]} */
  const observations = [];
  /** @type {{ index: number, event: unknown, why: string }[]} */
  const dropped = [];
  rows.forEach((raw, index) => {
    const event = eventOf(raw);
    const witnessed = event === undefined ? undefined : BY_EVENT.get(event);
    if (!witnessed) return;
    const { row, query } = placeLine(raw, /** @type {string} */ (event), earliest_ms);
    const unplaced = unplacedWhy(row);
    if (unplaced !== null) return void dropped.push({ index, event, why: unplaced });
    for (const entry of witnessed) {
      const placed = observationOf(row, entry, query);
      if (typeof placed === "string") dropped.push({ index, event, why: placed });
      else observations.push(placed);
    }
  });
  return { observations, dropped };
}

/** Why a row can't be placed at all, or null. @param {Row} row */
const unplacedWhy = (row) => {
  if (typeof row.event_id !== "string" || row.event_id === "") return "no event_id, so it can't be cited";
  if (typeof row.est_server_ms !== "number") return "no est_server_ms, so its time is unknown";
  return null;
};

/**
 * One row's observation of one fact, or why the row says nothing about it.
 * @param {Row} row a row `unplacedWhy` accepted
 * @param {{ fact: string, source: string, claim: string, failure_claims: readonly string[] }} entry
 * @param {(id: string) => string} query how a reader reruns the row
 * @returns {Readonly<Observation> | string}
 */
function observationOf(row, { fact, source, claim, failure_claims }, query) {
  const claimed = row[claim];
  if (claimed === undefined || claimed === null) return `no ${claim}, the field ${fact} compares`;
  const at = /** @type {number} */ (row.est_server_ms);
  const err = typeof row.clock_err_ms === "number" ? row.clock_err_ms : 0;
  const window = typeof row.duration_ms === "number" ? { from_ms: at, to_ms: at + row.duration_ms } : { from_ms: at - err, to_ms: at + err };
  /** @type {Record<string, string | number>} */
  const subject = {};
  for (const [field, key] of SUBJECT_FIELDS) {
    const found = subjectValue(row, field);
    if (found !== undefined) subject[key] = /** @type {string | number} */ (found);
  }
  /** @type {Record<string, string | number | boolean>} */
  const value = {};
  for (const [name, field] of Object.entries(row)) if (!NOT_VALUES.has(name) && (typeof field === "string" || typeof field === "number" || typeof field === "boolean")) value[name] = field;
  const id = String(row.event_id);
  return observation({
    id,
    fact,
    source,
    origin: typeof row.decision_id === "string" ? origin.decision(row.decision_id) : origin.measured(source, typeof row.client_session_id === "string" ? row.client_session_id : undefined),
    subject,
    window,
    claim: String(claimed),
    value,
    failure: failure_claims.includes(String(claimed)),
    query: query(id),
  });
}

/**
 * The watermarks a fixture stands for when it gives none: every source the checks read is complete to `asof_ms` with no gap and
 * emits every fact the registry lets it emit, one per seat for a per-seat source (one per client session on an attempt, which has no
 * seat yet).
 * @param {Declaration} declaration
 * @param {readonly CheckDef[]} catalogue
 * @param {number} asof_ms
 * @returns {Watermark[]}
 */
export function completeWatermarks(declaration, catalogue, asof_ms) {
  const sources = new Set(catalogue.flatMap((def) => [...def.requires, ...def.optional].flatMap((requirement) => requirement.from)));
  const perSeat = new Set(SOURCE_TABLE.filter((entry) => entry.per_seat).map((entry) => entry.source));
  const seats = declaration.kind === "episode" ? declaration.seats.map((seat) => seatKey(seat.participant)) : declaration.kind === "attempt" ? [sessionKey(declaration.id)] : [];
  return [...sources].sort().flatMap((source) => {
    const emits = Object.entries(FACTS)
      .filter(([, def]) => def.events.some((event) => event.source === source))
      .map(([fact]) => fact);
    return (perSeat.has(source) ? seats : [ITEM]).map((subject) => ({ source, subject, complete_to_ms: asof_ms, evidence_gaps: [], emits, build: `${source} fixture` }));
  });
}

/**
 * Judges a fixture with one symptom's check, the way the coverage gate and fault scenarios prove a rule.
 * @param {Fixture} fixture
 * @param {readonly CheckDef[]} catalogue
 * @param {string} code
 * @returns {{ verdict: Verdict, dropped: { index: number, event: unknown, why: string }[] }}
 */
export function judgeFixture(fixture, catalogue, code) {
  const only = catalogue.filter((def) => def.code === code);
  if (only.length === 0) throw new TypeError(`no check ${code} in the catalogue: add observability/rules/${code}.mjs`);
  const bundle = openBundle(profileFor(fixture.declaration, only, fixture.asof_ms), { asof_ms: fixture.asof_ms });
  const { observations, dropped } = observationsFromRows(fixture.rows, { earliest_ms: fixture.declaration.window.from_ms });
  for (const o of observations) bundle.add(o);
  for (const w of fixture.watermarks ?? completeWatermarks(fixture.declaration, only, fixture.asof_ms)) bundle.watermark(w);
  return { verdict: judge(bundle.seal(), only, { rules: rulesVersion(only, []), prior: null }), dropped };
}

/**
 * What a fixture proves about its symptom's rule, separate from the item's outcome: the item also needs the kernel's own backstops
 * read (problem reports for BLIND_SPOT), which a one-symptom fixture doesn't declare.
 * @param {Verdict} verdict
 * @param {string} code
 * @returns {{ findings: number, checked: number, eligible: number }}
 */
export function ruleResult(verdict, code) {
  const { checked, eligible } = verdict.coverage.by_code[code] ?? { checked: 0, eligible: 0 };
  return { findings: verdict.findings.filter((finding) => finding.code === code).length, checked, eligible };
}
