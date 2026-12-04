import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { repositoryRoot } from "../lib/repository.mjs";

function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\0")
    .filter(Boolean);
}

function read(root, file) {
  return readFileSync(path.join(root, file), "utf8");
}

const pgtypeBaseline = new Set(["apps/api/internal/observability/queries.go", "apps/api/internal/observability/queries_api_keys.go", "apps/api/internal/observability/queries_recording_pipeline.go", "apps/api/internal/observability/queries_recording_render_authority.go"]);

/** Repository invariants too small for their own Gate lane. Each error names its rule. */
export function repositoryRuleErrors(root = repositoryRoot) {
  const files = trackedFiles(root);
  const errors = [];
  const fail = (rule, file, message) => errors.push(`${file}: ${rule}: ${message}`);

  for (const file of files.filter((file) => /^apps\/api\/db\/migrations\/\d{14}_.+\.sql$/u.test(file))) {
    const source = read(root, file);
    if (!source.includes("-- +goose Up")) fail("migration-goose-sections", file, "migration has no goose Up section");
    if (!source.includes("-- +goose Down")) fail("migration-goose-sections", file, "migration has no goose Down section");
  }

  for (const file of files.filter((file) => file.startsWith("apps/api/internal/mcptools/") && file.endsWith(".go"))) {
    for (const match of read(root, file).matchAll(/"github\.com\/q9labs\/chalk\/apps\/api\/internal\/([a-z0-9_/-]+)"/g)) {
      if (match[1] !== "authentication") fail("mcptools-import-boundary", file, `mcptools may import only authentication from API internals, not ${match[1]}`);
    }
  }

  for (const file of files.filter((file) => file.startsWith("apps/api/internal/") && file.endsWith(".go") && !file.startsWith("apps/api/internal/adapters/"))) {
    if (pgtypeBaseline.has(file)) continue;
    if (/github\.com\/jackc\/pgx\/v5\/pgtype/.test(read(root, file))) fail("pgtype-confined-to-adapters", file, "pgtype import outside the Postgres adapters");
  }

  for (const file of files.filter((file) => file === "apps/sync/mix.exs" || file.startsWith("apps/sync/lib/"))) {
    if (/\bredis\b/iu.test(read(root, file))) fail("sync-no-redis-authority", file, "Redis is not in Sync's correctness path");
  }

  for (const file of files.filter((file) => file === "apps/mobile/app.config.ts" || file === "apps/mobile/app.json")) {
    const source = read(root, file);
    const expoSecret = source.match(/EXPO_PUBLIC_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|CREDENTIAL|BRIDGE)[A-Z0-9_]*/u);
    if (expoSecret) fail("mobile-public-env-secrets", file, `${expoSecret[0]} publishes a credential-shaped Expo variable`);
    const extraSecret = source.match(/(?:apiKey|guestCredential|inviteToken|devBridge|clientSecret|accessToken)\s*:/u);
    if (extraSecret) fail("mobile-public-env-secrets", file, "Expo extra holds a credential-shaped value");
  }

  for (const file of files.filter((file) => file.startsWith("apps/api/") && file.endsWith(".go") && file !== "apps/api/internal/artifactpolicy/policy.go")) {
    if (/\b4\s*\*\s*time\.Hour\b/u.test(read(root, file))) fail("single-recording-duration-constant", file, "use artifactpolicy.MaximumRecordingDuration instead of another four-hour literal");
  }

  for (const file of files.filter((file) => file.startsWith("features/media/sfu/") && file.endsWith(".go") && !file.endsWith("_test.go"))) {
    const sensitiveKey = read(root, file).match(/"(?:sdp|certificate|cert|request_body|body)"\s*,/u);
    if (sensitiveKey) fail("sfu-sensitive-log-fields", file, `SFU logs must not name or carry ${sensitiveKey[0].replace(/\s*,$/u, "")}`);
  }

  for (const file of files.filter((file) => path.posix.basename(file) === "budgets.json")) {
    if (file !== "perf/budgets.json") fail("single-performance-budget-file", file, "performance budgets live only in perf/budgets.json");
  }

  for (const file of files.filter((file) => /\.css$/u.test(file) && /^(?:packages\/ui|sdks\/typescript\/react|apps\/web\/src\/(?:components\/space|call-states))\//u.test(file))) {
    if (/(?:^|[;{\s])backdrop-filter\s*:/u.test(read(root, file))) fail("no-call-backdrop-filter", file, "the call UI does not use backdrop-filter");
  }

  for (const file of files.filter((file) => /\.mjs$/u.test(file) && /^(?:features\/scorecard|scripts\/prod-proof)\//u.test(file) && !/\.test\.mjs$/u.test(file))) {
    const source = read(root, file);
    if (!/scorecard[-$`{}/\w]*\.json|scorecard-\$\{/.test(source)) continue;
    if (!/parseScorecard|latency-card\.mjs/.test(source)) fail("scorecard-writers-validate", file, "a scorecard writer must build or copy a card validated by parseScorecard");
  }

  return errors;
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
