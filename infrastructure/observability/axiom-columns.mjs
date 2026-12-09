// @ts-check
/**
 * Measures the real columns of Chalk's Axiom log dataset against the field limit the registry declares, read-only. The registry
 * knows its own fields but not the free-form log attributes beside them, so the budget that matters is the dataset's real column
 * count: past the limit, Axiom rejects every event that would add a column. It also says which of the relay's evidence columns are
 * real columns yet (one appears with the first row that carries it).
 *
 * Usage: node infrastructure/observability/axiom-columns.mjs [--check]
 * Reads AXIOM_TOKEN or CHALK_AXIOM_QUERY_TOKEN. `--check` exits 1 when the dataset uses WARN_SHARE of its limit or more.
 */
import { readFileSync } from "node:fs";

const GENERATED = new URL("../../observability/generated/axiom-fields.json", import.meta.url);
/** The share of the field limit past which the check fails, so there is room to act before Axiom rejects events. */
const WARN_SHARE = 0.9;
const TIMEOUT_MS = 15_000;

/**
 * @param {{ token: string, fetchImpl?: typeof fetch, generated?: { log_dataset: string, field_limit: number, evidence_columns: string[] } }} options
 * @returns {Promise<{ dataset: string, columns: number, limit: number, share: number, over: boolean, evidence: { column: string, present: boolean }[] }>}
 */
export async function measure({ token, fetchImpl = fetch, generated = JSON.parse(readFileSync(GENERATED, "utf8")) }) {
  const { log_dataset: dataset, field_limit: limit, evidence_columns } = generated;
  const response = await fetchImpl(`https://api.axiom.co/v2/datasets/${encodeURIComponent(dataset)}/fields`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Axiom answered ${response.status} for the fields of ${dataset}`);
  const fields = /** @type {{ name: string }[]} */ (await response.json());
  if (!Array.isArray(fields)) throw new Error(`Axiom's fields of ${dataset} were not a list`);
  const names = new Set(fields.map((field) => field.name));
  const share = fields.length / limit;
  return { dataset, columns: fields.length, limit, share, over: share >= WARN_SHARE, evidence: evidence_columns.map((column) => ({ column, present: names.has(`attributes.${column}`) })) };
}

/** @param {Awaited<ReturnType<typeof measure>>} result */
export function render(result) {
  const missing = result.evidence.filter((one) => !one.present).map((one) => one.column);
  return [
    `axiom dataset=${result.dataset} columns=${result.columns} limit=${result.limit} used=${Math.round(result.share * 100)}%${result.over ? ` over ${Math.round(WARN_SHARE * 100)}%` : ""}`,
    `evidence columns ${result.evidence.length - missing.length}/${result.evidence.length} present${missing.length > 0 ? `; not seen yet: ${missing.join(", ")}` : ""}`,
  ];
}

if (import.meta.main) {
  const token = process.env.AXIOM_TOKEN ?? process.env.CHALK_AXIOM_QUERY_TOKEN;
  if (!token) {
    console.error("axiom-columns: set AXIOM_TOKEN or CHALK_AXIOM_QUERY_TOKEN to a token that can read the dataset");
    process.exitCode = 69;
  } else {
    const result = await measure({ token });
    console.log(render(result).join("\n"));
    if (process.argv.includes("--check") && result.over) process.exitCode = 1;
  }
}
