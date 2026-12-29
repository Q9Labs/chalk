/**
 * What the diagnosis's own source says it reads and produces, and what the producers say they emit, read straight from the files so
 * the invariants in invariants.test.mjs check the code as it is: the finding kinds the rules make, the fields the rules read, and
 * the events every producer emits against the events some engine reads.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DIAGNOSE = join(ROOT, "scripts/diagnose-call");

/** Every file under `dir` whose name passes `keep`, skipping dependencies and generated output. */
function filesUnder(dir, keep) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      if (name === "node_modules" || name === ".git" || name === "_build" || name === "deps") continue;
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (keep(name, path)) out.push(path);
    }
  };
  walk(join(ROOT, dir));
  return out;
}

const read = (path) => readFileSync(path, "utf8");
const test = (name) => /\.test\.|_test\.|test\.helpers|\.test-|fixtures?\//u.test(name);

/** The diagnosis's engine sources: every module but tests, goldens, fixtures and this simulation. */
const engineFiles = () => filesUnder("scripts/diagnose-call", (name, path) => name.endsWith(".mjs") && !test(name) && !/\/(sim|golden|fixtures)\//u.test(path)).concat(filesUnder("observability/rules", (name) => name.endsWith(".mjs")));

/** The kinds the engine's rules can produce: every literal a `finding(` call names first, and the outcome map's kinds. */
export function producedKinds() {
  const kinds = new Map();
  const add = (kind, path) => kinds.set(kind, [...(kinds.get(kind) ?? []), relative(DIAGNOSE, path)]);
  for (const path of engineFiles().filter((file) => file.startsWith(DIAGNOSE) && !file.includes("/live/") && !file.includes("/proof/") && !file.includes("/output/"))) {
    const text = read(path);
    for (const call of text.matchAll(/\bfinding\(\s*([^,]+),/gu)) for (const literal of call[1].matchAll(/"([a-z_]+)"/gu)) add(literal[1], path);
    // sessions.mjs names a session's fault through its outcome map and `faultOf`, not a literal in the `finding(` call.
    if (!path.endsWith("/sessions.mjs")) continue;
    for (const entry of text.matchAll(/^\s+\w+: \["([a-z_]+)", /gmu)) add(entry[1], path);
    for (const entry of text.matchAll(/\{ kind: "([a-z_]+)"/gu)) add(entry[1], path);
  }
  return kinds;
}

/** The fields a rule reads through `attr`, `number` or `flag`, and the client fields the sweep's queries read through `field`. */
export function readFields() {
  const fields = new Map();
  for (const path of engineFiles().filter((file) => file.startsWith(DIAGNOSE))) {
    const text = read(path);
    for (const match of text.matchAll(/\b(?:attr|number|flag)\(\s*[\w.?[\]]+\s*,\s*"([a-z_]+)"\s*\)/gu)) fields.set(match[1], [...new Set([...(fields.get(match[1]) ?? []), relative(DIAGNOSE, path)])]);
    for (const match of text.matchAll(/\bfield\("([a-z_]+)"\)/gu)) fields.set(match[1], [...new Set([...(fields.get(match[1]) ?? []), relative(DIAGNOSE, path)])]);
  }
  return fields;
}

const json = (path) => JSON.parse(read(join(ROOT, path)));

/** The fields some producer declares: the registry's Axiom fields, the SDK's telemetry event fields, and the database rows' fields. */
export function declaredFields() {
  const declared = new Set(json("observability/generated/axiom-fields.json").families.flatMap((family) => family.fields.map((field) => field.name)));
  const schemas = json("contract/generated/openapi.json").components.schemas;
  const resolve = (node) => (node?.$ref ? schemas[node.$ref.split("/").pop()] : node);
  const walk = (node) => {
    const schema = resolve(node);
    for (const [name, child] of Object.entries(schema?.properties ?? {})) {
      declared.add(name);
      walk(resolve(child)?.items ?? child);
    }
  };
  walk(resolve(schemas.TelemetryRequest.properties.events.items));
  for (const match of read(join(DIAGNOSE, "database.mjs")).matchAll(/'([a-z_]+)', /gu)) declared.add(match[1]);
  return declared;
}

/** Every string literal in the producers' sources: a field a rule reads that no producer ever names can never be set. */
export function producerLiterals() {
  const literals = new Set();
  const sources = [
    ...filesUnder("apps/api/internal", (name) => name.endsWith(".go") && !test(name)),
    ...filesUnder("features/media/sfu/internal", (name) => name.endsWith(".go") && !test(name)),
    ...filesUnder("apps/api/cmd", (name) => name.endsWith(".go") && !test(name)),
    ...filesUnder("apps/sync/lib", (name) => name.endsWith(".ex")),
    ...filesUnder("sdks/typescript/client/src", (name) => name.endsWith(".ts") && !test(name)),
  ];
  for (const path of sources) for (const match of read(path).matchAll(/["'`:]([a-z][a-z0-9_]*)["'`:\s]/gu)) literals.add(match[1]);
  // Sync names its span fields as atom keys, like `%{client_ip: ip}`.
  for (const path of filesUnder("apps/sync/lib", (name) => name.endsWith(".ex"))) for (const match of read(path).matchAll(/[{\s]([a-z][a-z0-9_]*): /gu)) literals.add(match[1]);
  return literals;
}

/**
 * Every event a producer emits: the API's and recorder's `"event", "<name>"` log attributes, the SFU node's event names, Sync's
 * `sync.*` event and span names, the SDK's telemetry types as `sdk.telemetry:<type>` and its kernel records.
 */
export function emittedEvents() {
  const events = new Map();
  const add = (event, path) => events.set(event, relative(ROOT, path));
  for (const path of [...filesUnder("apps/api/internal", (name) => name.endsWith(".go") && !test(name)), ...filesUnder("apps/api/cmd", (name) => name.endsWith(".go") && !test(name))]) {
    for (const match of read(path).matchAll(/"event",\s*"([a-z_]+\.[a-z_.]+)"/gu)) add(match[1], path);
  }
  for (const path of filesUnder("features/media/sfu/internal", (name) => name.endsWith(".go") && !test(name))) for (const match of read(path).matchAll(/"(sfu\.[a-z_]+\.[a-z_.]+)"/gu)) add(match[1], path);
  for (const path of filesUnder("apps/sync/lib", (name) => name.endsWith(".ex"))) for (const match of read(path).matchAll(/"(sync\.(?:websocket|episode|http|readiness|media)\.[a-z_.]+)"/gu)) add(match[1], path);
  const openapi = join(ROOT, "contract/generated/openapi.json");
  const schemas = json("contract/generated/openapi.json").components.schemas;
  const item = schemas.TelemetryRequest.properties.events.items;
  for (const type of (item.$ref ? schemas[item.$ref.split("/").pop()] : item).properties.type.enum) add(`sdk.telemetry:${type}`, openapi);
  for (const match of read(join(ROOT, "sdks/typescript/client/src/obs/registry.ts")).matchAll(/^ {2}"(client\.[a-z_.]+)": \{ kind/gmu)) add(match[1], join(ROOT, "sdks/typescript/client/src/obs/registry.ts"));
  return events;
}

/** Every quoted word in the engines' sources, the registry's legacy matches and the alert query the sweep runs: what some engine reads. */
export function consumedNames() {
  const names = new Set();
  const texts = [...engineFiles().map(read), read(join(ROOT, "infrastructure/observability/production-alerts/connection-reports.apl"))];
  for (const text of texts) for (const match of text.matchAll(/["'`]([a-z_]+(?:\.[a-z_]+)*)["'`]/gu)) names.add(match[1]);
  for (const event of json("observability/generated/registry.json").events) if (event.legacy?.match?.event) names.add(event.name);
  return names;
}

/** Whether an emitted event is read by name, or, for an SDK telemetry type, by its type. */
export const consumed = (names, event) => (event.startsWith("sdk.telemetry:") ? names.has(event.slice("sdk.telemetry:".length)) : names.has(event));
