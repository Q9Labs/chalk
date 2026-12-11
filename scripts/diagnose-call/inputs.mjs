import { existsSync, readFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

/**
 * What the observability coverage gate (scripts/gates/obs-coverage.mjs) reads outside observability/: each symptom's fault scenario and
 * emit sites, as the coverage graph names them, and each chain hop's test, as the chain's hops.json names it.
 * @returns {string[]}
 */
function coverageFiles() {
  const { symptoms } = readJson("observability/generated/coverage-graph.json");
  return symptoms.flatMap((symptom) => {
    const hops = `observability/fixtures/${symptom.code}/chain/hops.json`;
    const hopTests = existsSync(new URL(hops, root)) ? readJson(hops).hops.map((hop) => hop.test) : [];
    const emitSites = symptom.events.flatMap((event) => event.emit_sites.map((site) => site.path));
    return [...(symptom.fault_scenario ? [symptom.fault_scenario] : []), ...emitSites, ...hopTests];
  });
}

/**
 * The checker's own files, its thresholds and the alert query the sweep runs, and the code that writes what it reads: every producer's
 * sources (the API and its read commands, the SFU node, Sync and the SDK), the API's schema and the OpenAPI contract that names the
 * client's telemetry fields. The simulation's event ratchet (sim/invariants.test.mjs) reads every producer source for the events it
 * emits, so a new event anywhere in them runs this lane. The same lane runs the observability coverage gate, so its inputs are here
 * too: the registry, rules, fixtures and chains under observability/, and the code the coverage graph names.
 */
export const DIAGNOSE_CALL_INPUTS = [
  "scripts/diagnose-call",
  "observability",
  ...coverageFiles(),
  "infrastructure/observability/production-alerts/call-verdict",
  "infrastructure/observability/production-alerts/connection-reports.apl",
  "features/media/sfu/internal",
  "apps/api/internal",
  "apps/api/cmd",
  "apps/api/db/schema.sql",
  "apps/api/db/migrations",
  "apps/sync/lib",
  "sdks/typescript/client/src",
  "contract/generated/openapi.json",
];

/** The lane runs the diagnosis tests and the observability coverage gate with its tests. */
export const DIAGNOSE_CALL_TESTS = ["scripts/diagnose-call/**/*.test.mjs", "scripts/gates/obs-coverage.mjs", "scripts/gates/obs-coverage.test.mjs"];
