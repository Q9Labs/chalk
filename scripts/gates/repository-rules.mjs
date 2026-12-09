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

/** Repository invariants too small for their own Gate lane. Each error names its rule. */
export function repositoryRuleErrors(root = repositoryRoot) {
  const files = trackedFiles(root);
  return [migrationErrors, mcptoolsErrors, pgtypeErrors, syncRedisErrors, mobilePublicEnvErrors, recordingDurationErrors, sfuSensitiveLogErrors, budgetFileErrors, backdropFilterErrors, scorecardWriterErrors, fixtureSizeErrors, localOnlyErrors].flatMap((check) => check(root, files));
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
