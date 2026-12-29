/** Axiom's query client for the diagnosis: one query, its rows, and whether the row cap cut it off. */
import { createHash } from "node:crypto";

const ROW_CAP = 5000;
const ID = /^[\w.:-]{1,128}$/u;
const EVIDENCE_PREFIX = "chalk-evidence-v2:";

/** An id may go into a query only when it is made of the characters ids are made of. */
export function quote(id) {
  if (!ID.test(id)) throw new Error(`refusing to put "${id.slice(0, 20)}" in a query: it is not an id`);
  return `'${id}'`;
}

/** Splits a list of ids so one query never names more than `size` of them. */
export function chunks(ids, size = 100) {
  const parts = [];
  for (let at = 0; at < ids.length; at += size) parts.push(ids.slice(at, at + size));
  return parts;
}

const REFUSED_FIELD = /invalid field: \\?"attributes\.(\w+)\\?"/u;

/**
 * Names the optional field a 400 refused, and nothing else of the response: `withFields` reads it to drop that field and ask
 * again, while the dataset and the response text stay out of the error.
 */
async function refusedField(response) {
  const field = REFUSED_FIELD.exec(await response.text().catch(() => ""))?.[1];
  return field ? `: invalid field: "attributes.${field}"` : "";
}

async function post({ token, org, dataset, apl, start, end, signal }, fetchImpl, format = "legacy") {
  const response = await fetchImpl(`https://api.axiom.co/v1/datasets/_apl?format=${format}`, {
    method: "POST",
    signal,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(org ? { "x-axiom-org-id": org } : {}) },
    body: JSON.stringify({ apl: `['${dataset}'] | ${apl} | take ${ROW_CAP}`, startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() }),
  });
  if (!response.ok) throw new Error(`Axiom answered HTTP ${response.status}${await refusedField(response)}`);
  const body = await response.json();
  // A 200 can still be partial (a timed-out shard, an estimate): reading it as the whole answer would undercount silently.
  if (body?.status?.isPartial || body?.status?.isEstimate) throw new Error("Axiom returned a partial result");
  return body;
}

export async function axiom(query, fetchImpl) {
  const body = await post(query, fetchImpl);
  const rows = (body.matches ?? []).map((match) => unpackEvidence({ _time: match._time, _rowId: match._rowId, ...compact(match.data) }));
  return { rows, truncated: rows.length >= ROW_CAP };
}

/**
 * The same rows in Axiom's table format: each column once with its values, where the row format repeats all 400 column names in every
 * row and took seven times as long when measured. The table has no row ids, so a row's id here is a hash of what it says; only a reader that cites
 * no row, the sweep, may use it.
 */
export async function axiomTable(query, fetchImpl) {
  const { fields, columns } = (await post(query, fetchImpl, "tabular")).tables[0];
  const paths = fields.map((field) => field.name.split("."));
  const total = columns[0]?.length ?? 0;
  const rows = Array.from({ length: total }, (_, at) => {
    const row = {};
    paths.forEach((path, column) => {
      const value = compact(columns[column][at]);
      if (!isEmpty(value)) place(row, path, value);
    });
    delete row._sysTime;
    return unpackEvidence({ ...row, _rowId: createHash("sha256").update(JSON.stringify(row)).digest("base64url").slice(0, 22) });
  });
  return { rows, truncated: total >= ROW_CAP };
}

/** Puts a value into the nested object a dotted column names. @param {Record<string, any>} row @param {string[]} path @param {unknown} value */
function place(row, path, value) {
  let inner = row;
  for (const key of path.slice(0, -1)) inner = inner[key] ??= {};
  inner[path.at(-1)] = value;
}

const isEmpty = (value) => value === null || value === undefined || value === "" || (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);

/**
 * A row without its empty fields. Axiom gives every row every column of the dataset, mostly null (an SFU stats row is 8 KB, 393
 * fields), and the readers treat null and "" as absent (rows.mjs `field`), so dropping them changes no verdict and keeps a day's
 * sweep in memory.
 */
function compact(value) {
  if (Array.isArray(value) || value === null || typeof value !== "object") return value;
  const kept = Object.entries(value)
    .map(([key, inner]) => [key, compact(inner)])
    .filter(([, inner]) => !isEmpty(inner));
  return Object.fromEntries(kept);
}

function unpackEvidence(logRow) {
  // A row the API relay logged for another producer (no Axiom grant) names it in `evidence_service`; the log's own `service` is the API's.
  const row = typeof logRow.evidence_service === "string" ? { ...logRow, service: logRow.evidence_service } : logRow;
  if (typeof row.body !== "string" || !row.body.startsWith(EVIDENCE_PREFIX)) return row;
  try {
    const attributes = JSON.parse(row.body.slice(EVIDENCE_PREFIX.length));
    if (attributes && typeof attributes === "object" && !Array.isArray(attributes)) {
      const { body: _, ...indexes } = row;
      return { ...indexes, attributes };
    }
  } catch {
    // A damaged body can leave its indexes visible but never counts as evidence.
  }
  return row;
}

/**
 * Runs a query that names optional fields. Axiom refuses a field the dataset has never seen, which is what a dataset
 * looks like before the build that logs the field is deployed; drop that field, say so, and ask again.
 * `absent` is the set of fields already known missing from this dataset. It is read before the first attempt and
 * added to when Axiom refuses one, so a field is found missing, and reported through `onAbsent`, once per run
 * and not once per query or per chunk of ids.
 */
export async function withFields(fields, build, run, onAbsent, absent = new Set()) {
  const present = new Set(fields.filter((name) => !absent.has(name)));
  for (let attempt = 0; attempt <= fields.length; attempt += 1) {
    try {
      return await run(build(present));
    } catch (error) {
      const refused = REFUSED_FIELD.exec(error.message)?.[1];
      if (!refused || !present.delete(refused)) throw error;
      absent.add(refused);
      onAbsent(refused);
    }
  }
  return { rows: [], truncated: false };
}
