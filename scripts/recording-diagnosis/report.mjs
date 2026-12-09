// Reads why Recordings and Transcripts failed in a time window from the production logs, and writes
// the rows for an operator to read. The rows hold production identifiers, so the workflow encrypts
// them before they leave the runner and this script prints counts only.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const AXIOM_URL = "https://api.axiom.co/v1/datasets/_apl?format=tabular";
const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// A slice small enough that its rows stay under the row cap on a busy day.
const SLICE_MS = 6 * 60 * 60 * 1000;
const ROW_CAP = 20_000;
// Episodes are asked for in groups so the query text stays bounded.
const EPISODE_BATCH = 100;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The recorder, render and transcription events, and the call events that show whether anyone sent media.
// "record" covers recording.*, recording_sources.*, and the recorder's own and its fleet's events (recorder.*,
// recorder_fleet.*), which show why a recorder came late; "transcript" covers transcript.* and transcription.*.
const PIPELINE_PREFIXES = ["record", "transcript"];
const PIPELINE_EVENTS = ["dispatcher_assignment_failed", "provider_schema_invalid", "provider_script_unconverted", "finalize_failed", "sfu.source_lease_node_failed", "sfu.source_lease_renewal_failed", "workload.release_superseded"];
const CALL_EVENTS = ["sfu.session.registered", "sfu.session.closed", "sfu.session.refused", "sfu.publication.started", "sfu.publication.held", "sfu.media.ingress", "sfu.unmute.first_voiced"];

const literal = (value) => `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

export function readWindow(env) {
  const since = Date.parse(env.DIAGNOSIS_SINCE ?? "");
  const until = Date.parse(env.DIAGNOSIS_UNTIL ?? "");
  if (!Number.isFinite(since) || !Number.isFinite(until)) throw new Error("DIAGNOSIS_SINCE and DIAGNOSIS_UNTIL must be UTC timestamps");
  if (until <= since) throw new Error("DIAGNOSIS_UNTIL must be after DIAGNOSIS_SINCE");
  if (until - since > MAX_WINDOW_MS) throw new Error("The window may be at most 7 days");
  return { since, until };
}

export function slices({ since, until }) {
  const out = [];
  for (let start = since; start < until; start += SLICE_MS) out.push({ start, end: Math.min(until, start + SLICE_MS) });
  return out;
}

export function pipelineQuery(dataset) {
  return `[${literal(dataset)}]
| extend event=tostring(['attributes.event'])
| where ${PIPELINE_PREFIXES.map((prefix) => `event startswith ${literal(prefix)}`).join(" or ")} or event in (${PIPELINE_EVENTS.map(literal).join(", ")})
| take ${ROW_CAP}`;
}

export function callQuery(dataset, episodeIds) {
  const ids = episodeIds.filter((id) => uuid.test(id));
  if (!ids.length) throw new Error("callQuery needs at least one Episode id");
  return `[${literal(dataset)}]
| extend event=tostring(['attributes.event'])
| where event in (${CALL_EVENTS.map(literal).join(", ")})
| where tostring(['attributes.episode_id']) in (${ids.map(literal).join(", ")})
| take ${ROW_CAP}`;
}

// Tabular columns to one object per row, without the empty fields every wide dataset carries.
export function rowsFromTabular(body) {
  const table = body?.tables?.[0];
  if (!Array.isArray(body?.tables) || !Array.isArray(table?.fields) || !Array.isArray(table?.columns)) {
    throw new Error("Axiom returned a malformed tabular response");
  }
  const names = table.fields.map((field) => field?.name);
  const count = table.columns[0]?.length ?? 0;
  const rows = [];
  for (let i = 0; i < count; i++) {
    const row = {};
    names.forEach((name, j) => {
      const value = table.columns[j]?.[i];
      if (value !== null && value !== undefined && value !== "") row[name] = value;
    });
    rows.push(row);
  }
  return rows;
}

export function episodeIdsOf(rows) {
  const ids = new Set();
  for (const row of rows) {
    const id = row["attributes.episode_id"];
    if (typeof id === "string" && uuid.test(id)) ids.add(id.toLowerCase());
  }
  return [...ids].sort();
}

// Counts by event and outcome only: no identifier reaches the public log.
export function summarize(rows) {
  const counts = {};
  for (const row of rows) {
    const key = [row.event ?? row["attributes.event"] ?? "unknown", row["attributes.outcome"] ?? row["attributes.reason"] ?? row["attributes.error_code"]].filter(Boolean).join(" ");
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

async function query(token, apl, { start, end }) {
  const response = await fetch(AXIOM_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ apl, startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() }),
  });
  if (!response.ok) throw new Error(`Axiom query failed with HTTP ${response.status}`);
  return rowsFromTabular(await response.json());
}

async function collect(token, apl, window) {
  const rows = [];
  let truncated = 0;
  for (const slice of slices(window)) {
    const part = await query(token, apl, slice);
    if (part.length >= ROW_CAP) truncated++;
    rows.push(...part);
  }
  return { rows, truncated };
}

async function main() {
  const out = process.argv[process.argv.indexOf("--out") + 1];
  const token = process.env.CHALK_AXIOM_QUERY_TOKEN;
  const dataset = process.env.CHALK_AXIOM_LOG_DATASET;
  if (!process.argv.includes("--out") || !out) throw new Error("Usage: report.mjs --out <directory>");
  if (!token || !dataset) throw new Error("CHALK_AXIOM_QUERY_TOKEN and CHALK_AXIOM_LOG_DATASET are required");
  const window = readWindow(process.env);

  const pipeline = await collect(token, pipelineQuery(dataset), window);
  const episodes = episodeIdsOf(pipeline.rows);
  const calls = { rows: [], truncated: 0 };
  for (let i = 0; i < episodes.length; i += EPISODE_BATCH) {
    const part = await collect(token, callQuery(dataset, episodes.slice(i, i + EPISODE_BATCH)), window);
    calls.rows.push(...part.rows);
    calls.truncated += part.truncated;
  }

  await mkdir(out, { recursive: true });
  const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(join(out, "pipeline-events.jsonl"), lines(pipeline.rows));
  await writeFile(join(out, "call-events.jsonl"), lines(calls.rows));
  const summary = {
    window: { since: new Date(window.since).toISOString(), until: new Date(window.until).toISOString() },
    pipeline: { rows: pipeline.rows.length, truncatedSlices: pipeline.truncated, byEvent: summarize(pipeline.rows) },
    calls: { episodes: episodes.length, rows: calls.rows.length, truncatedSlices: calls.truncated, byEvent: summarize(calls.rows) },
  };
  await writeFile(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(`Pipeline rows: ${pipeline.rows.length} (${pipeline.truncated} slices at the row cap). Episodes: ${episodes.length}. Call rows: ${calls.rows.length} (${calls.truncated} slices at the row cap).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Recording diagnosis failed");
    process.exit(1);
  });
}
