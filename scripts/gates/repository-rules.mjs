import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { repositoryRoot } from "../lib/repository.mjs";

function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\0")
    .filter((file) => file && existsSync(path.join(root, file)));
}

function read(root, file) {
  return readFileSync(path.join(root, file), "utf8");
}

function failure(rule, file, message) {
  return `${file}: ${rule}: ${message}`;
}

const pgtypeBaseline = new Set(["apps/api/internal/observability/queries.go", "apps/api/internal/observability/queries_api_keys.go", "apps/api/internal/observability/queries_recording_pipeline.go", "apps/api/internal/observability/queries_recording_render_authority.go"]);

function migrationErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => /^apps\/api\/db\/migrations\/\d{14}_.+\.sql$/u.test(file))) {
    const source = read(root, file);
    if (!source.includes("-- +goose Up")) errors.push(failure("migration-goose-sections", file, "migration has no goose Up section"));
    if (!source.includes("-- +goose Down")) errors.push(failure("migration-goose-sections", file, "migration has no goose Down section"));
  }
  return errors;
}

function mcptoolsErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => file.startsWith("apps/api/internal/mcptools/") && file.endsWith(".go"))) {
    for (const match of read(root, file).matchAll(/"github\.com\/q9labs\/chalk\/apps\/api\/internal\/([a-z0-9_/-]+)"/g)) {
      if (match[1] !== "authentication") errors.push(failure("mcptools-import-boundary", file, `mcptools may import only authentication from API internals, not ${match[1]}`));
    }
  }
  return errors;
}

function pgtypeErrors(root, files) {
  return files
    .filter((file) => file.startsWith("apps/api/internal/") && file.endsWith(".go") && !file.startsWith("apps/api/internal/adapters/") && !pgtypeBaseline.has(file) && /github\.com\/jackc\/pgx\/v5\/pgtype/.test(read(root, file)))
    .map((file) => failure("pgtype-confined-to-adapters", file, "pgtype import outside the Postgres adapters"));
}

function syncRedisErrors(root, files) {
  return files.filter((file) => (file === "apps/sync/mix.exs" || file.startsWith("apps/sync/lib/")) && /\bredis\b/iu.test(read(root, file))).map((file) => failure("sync-no-redis-authority", file, "Redis is not in Sync's correctness path"));
}

function mobilePublicEnvErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => file === "apps/mobile/app.config.ts" || file === "apps/mobile/app.json")) {
    const source = read(root, file);
    const expoSecret = source.match(/EXPO_PUBLIC_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|CREDENTIAL|BRIDGE)[A-Z0-9_]*/u);
    if (expoSecret) errors.push(failure("mobile-public-env-secrets", file, `${expoSecret[0]} publishes a credential-shaped Expo variable`));
    if (/(?:apiKey|guestCredential|inviteToken|devBridge|clientSecret|accessToken)\s*:/u.test(source)) errors.push(failure("mobile-public-env-secrets", file, "Expo extra holds a credential-shaped value"));
  }
  return errors;
}

function recordingDurationErrors(root, files) {
  return files
    .filter((file) => file.startsWith("apps/api/") && file.endsWith(".go") && file !== "apps/api/internal/artifactpolicy/policy.go" && /\b4\s*\*\s*time\.Hour\b/u.test(read(root, file)))
    .map((file) => failure("single-recording-duration-constant", file, "use artifactpolicy.MaximumRecordingDuration instead of another four-hour literal"));
}

function sfuSensitiveLogErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => file.startsWith("features/media/sfu/") && file.endsWith(".go") && !file.endsWith("_test.go"))) {
    const sensitiveKey = read(root, file).match(/"(?:sdp|certificate|cert|request_body|body)"\s*,/u);
    if (sensitiveKey) errors.push(failure("sfu-sensitive-log-fields", file, `SFU logs must not name or carry ${sensitiveKey[0].replace(/\s*,$/u, "")}`));
  }
  return errors;
}

function budgetFileErrors(_root, files) {
  return files.filter((file) => path.posix.basename(file) === "budgets.json" && file !== "perf/budgets.json").map((file) => failure("single-performance-budget-file", file, "performance budgets live only in perf/budgets.json"));
}

function backdropFilterErrors(root, files) {
  return files
    .filter((file) => /\.css$/u.test(file) && /^(?:packages\/ui|sdks\/typescript\/react|apps\/web\/src\/(?:components\/space|call-states))\//u.test(file) && /(?:^|[;{\s])backdrop-filter\s*:/u.test(read(root, file)))
    .map((file) => failure("no-call-backdrop-filter", file, "the call UI does not use backdrop-filter"));
}

function scorecardWriterErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => /\.mjs$/u.test(file) && /^(?:features\/scorecard|scripts\/prod-proof)\//u.test(file) && !/\.test\.mjs$/u.test(file))) {
    const source = read(root, file);
    if (/scorecard[-$`{}/\w]*\.json|scorecard-\$\{/.test(source) && !/parseScorecard|latency-card\.mjs/.test(source)) errors.push(failure("scorecard-writers-validate", file, "a scorecard writer must build or copy a card validated by parseScorecard"));
  }
  return errors;
}

// Fixtures an author writes by hand and an agent reads whole stay short; a chain hand-off file is written by a test and compared, never read.
const fixtureLineCap = 250;
function fixtureSizeErrors(root, files) {
  return files
    .filter((file) => /^observability\/fixtures\/.+\.json$/u.test(file) && !file.includes("/chain/"))
    .filter((file) => read(root, file).trimEnd().split("\n").length > fixtureLineCap)
    .map((file) => failure("fixture-line-cap", file, `a fixture is at most ${fixtureLineCap} lines; keep the rows the symptom needs, or have a chain hop write it under chain/`));
}

// A browser test that reads the seed token from a local dev stack cannot run on a clean CI machine, so it says so with @localOnly.
function localOnlyErrors(root, files) {
  return files
    .filter((file) => /^tests\/[^/]+\.e2e\.ts$/u.test(file))
    .filter((file) => read(root, file).includes(".private/chalk-dev/seed.json") && !/@localOnly\b/u.test(read(root, file)))
    .map((file) => failure("local-only-e2e-tag", file, "reads .private/chalk-dev/seed.json, so it must say `@localOnly` and why (for example in a header comment)"));
}

const goImports = (source) => [...source.matchAll(/^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"\s]+)"\s*$/gmu)].map((match) => match[1]);
const importsPion = (source) => goImports(source).some((imported) => imported.startsWith("github.com/pion/"));

// The API is the media control plane. Only the recorder's capture and decode packages join a call as a WebRTC peer; every
// other API package stays out of the RTP packet plane, and no API code reaches into the SFU's data plane.
const apiMediaPeerPackages = ["apps/api/internal/adapters/pion/", "apps/api/internal/recorderworker/", "apps/api/internal/recordingdecode/"];
function apiPacketPlaneErrors(root, files) {
  const errors = [];
  const goFiles = files.filter((file) => file.startsWith("apps/api/") && file.endsWith(".go"));
  for (const file of goFiles) {
    const peer = apiMediaPeerPackages.some((prefix) => file.startsWith(prefix));
    for (const imported of goImports(read(root, file))) {
      if (imported.includes("features/media/sfu/internal")) errors.push(failure("api-no-rtp-packet-plane", file, `the API must not import the SFU data plane (${imported})`));
      else if (!peer && imported.startsWith("github.com/pion/")) errors.push(failure("api-no-rtp-packet-plane", file, `only the recorder's media peer packages may import ${imported}; the API controls media and never handles packets`));
    }
  }
  for (const prefix of apiMediaPeerPackages.filter((prefix) => goFiles.some((file) => file.startsWith(prefix)) && !goFiles.some((file) => file.startsWith(prefix) && importsPion(read(root, file))))) {
    errors.push(failure("api-no-rtp-packet-plane", prefix, "no longer imports pion, so remove it from apiMediaPeerPackages"));
  }
  return errors;
}

const sfuDatabaseImport = /^(?:database\/sql(?:\/|$)|github\.com\/jackc\/pg|github\.com\/lib\/pq(?:\/|$)|github\.com\/q9labs\/chalk\/apps\/api\/internal\/adapters\/postgres)/u;
function sfuDatabaseErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => file.startsWith("features/media/sfu/") && (file.endsWith(".go") || path.posix.basename(file) === "go.mod"))) {
    const source = read(root, file);
    const imports = file.endsWith(".go") ? goImports(source) : [...source.matchAll(/^\s*(?:require\s+)?(\S+)\s+v\S+/gmu)].map((match) => match[1]);
    const database = imports.find((imported) => sfuDatabaseImport.test(imported));
    if (database) errors.push(failure("sfu-no-database", file, `the SFU never reads Postgres, so it must not depend on ${database}`));
  }
  return errors;
}

// SFU fleet topology is the standing node list, control addresses, hosts and regions. Only the API knows it.
const sfuTopologyName = /\b(?:[A-Z][A-Z0-9]*_)*SFU_(?:NODES?|CONTROL|HOSTS?|REGIONS?)[A-Z0-9_]*\b/u;
// Literal SFU control-API paths from features/media/sfu/protocol/routes.go. Sync's own /readyz route is not one.
const sfuControlPath = /["'](?:\/v1)?\/(?:sessions(?:\/|["'])|episodes\/(?:end|reserve|retire|sources)|drain|undrain)/u;
function syncDirectSfuErrors(root, files) {
  const errors = [];
  for (const file of files.filter((file) => /^apps\/sync\/(?:lib|config)\/.+\.exs?$/u.test(file))) {
    const source = read(root, file);
    const found = source.match(sfuTopologyName) ?? source.match(sfuControlPath);
    if (found) errors.push(failure("sync-no-direct-sfu", file, `${found[0]} is SFU topology or an SFU control path; Sync reaches media only through the API`));
  }
  return errors;
}

const clientSource = (file) => /^(?:sdks\/typescript\/[^/]+\/src|apps\/web\/src|apps\/mobile\/src)\//u.test(file) && /\.[cm]?[jt]sx?$/u.test(file) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file);
const clientNodeSelection = /\b(?:select|pick|choose)Sfu(?:Node|Host|Region)s?\b|\bsfu(?:Nodes|NodeList|Hosts|Regions)\b/u;
function clientSfuSelectionErrors(root, files) {
  const errors = [];
  for (const file of files.filter(clientSource)) {
    const source = read(root, file);
    const found = source.match(sfuTopologyName) ?? source.match(clientNodeSelection);
    if (found) errors.push(failure("client-no-sfu-node-selection", file, `${found[0]} names or picks SFU nodes; a client connects only to the SFU endpoint and token the API issues`));
  }
  return errors;
}

/** The text between the bracket at `open` and its match. */
function balanced(source, open) {
  const close = { "(": ")", "{": "}" }[source[open]];
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === source[open]) depth += 1;
    else if (source[index] === close && --depth === 0) return source.slice(open + 1, index);
  }
  return source.slice(open + 1);
}

// A permission change, a device change or a recovery watch says a device may work again. The callback may clear the
// refusal, but turning the device on is the person's choice, so it never enables a device or replays the failed command.
const recoveryRegistration = /\baddEventListener\(\s*["'](?:change|devicechange)["']\s*,|\bwatch(?:Recovery)?\(/gu;
const deviceTurnOn = /\bset(?:Microphone|Camera)Enabled\(\s*true\b|\benable(?:Microphone|Camera)\s*\(|\.retry\(/u;
// Shrink-only: files that still replay the refused command on recovery until #1996 lands. Never add to it.
const permissionAutoUnmuteBaseline = new Set(["sdks/typescript/react/src/components/device-access/store.ts"]);
function recoveryCallbacks(source) {
  const callbacks = [];
  for (const match of source.matchAll(recoveryRegistration)) {
    const callArguments = balanced(source, source.indexOf("(", match.index));
    callbacks.push(callArguments);
    // A handler passed by name is checked where this file defines it.
    const handler = callArguments.match(/(?:^|,)\s*([A-Za-z_][\w]*)\s*$/u)?.[1];
    const definition = handler ? source.search(new RegExp(String.raw`\bfunction\s+${handler}\b|\b${handler}\s*=(?!=)`, "u")) : -1;
    if (definition >= 0) callbacks.push(balanced(source, source.indexOf("{", definition)));
  }
  return callbacks;
}
function permissionAutoUnmuteErrors(root, files) {
  const errors = [];
  const violating = new Set();
  for (const file of files.filter(clientSource)) {
    const turnOn = recoveryCallbacks(read(root, file))
      .map((callback) => callback.match(deviceTurnOn))
      .find(Boolean);
    if (!turnOn) continue;
    violating.add(file);
    if (!permissionAutoUnmuteBaseline.has(file)) errors.push(failure("client-no-permission-auto-unmute", file, `${turnOn[0]} runs from a permission, device-change or recovery callback; mark the device ready and let the person turn it on`));
  }
  for (const file of [...permissionAutoUnmuteBaseline].filter((file) => files.includes(file) && !violating.has(file))) {
    errors.push(failure("client-no-permission-auto-unmute", file, "no longer turns a device on from a recovery callback, so remove it from permissionAutoUnmuteBaseline"));
  }
  return errors;
}

/** Repository invariants too small for their own Gate lane. Each error names its rule. */
export function repositoryRuleErrors(root = repositoryRoot) {
  const files = trackedFiles(root);
  return [
    migrationErrors,
    mcptoolsErrors,
    pgtypeErrors,
    syncRedisErrors,
    mobilePublicEnvErrors,
    recordingDurationErrors,
    sfuSensitiveLogErrors,
    budgetFileErrors,
    backdropFilterErrors,
    scorecardWriterErrors,
    fixtureSizeErrors,
    localOnlyErrors,
    apiPacketPlaneErrors,
    sfuDatabaseErrors,
    syncDirectSfuErrors,
    clientSfuSelectionErrors,
    permissionAutoUnmuteErrors,
  ].flatMap((check) => check(root, files));
}

if (import.meta.main) {
  const errors = repositoryRuleErrors();
  if (errors.length > 0) {
    console.error(`Repository rules failed:\n${errors.map((error) => `- ${error}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log("Repository rules passed.");
  }
}
