import { spawnCommand } from "../lib/platform.mjs";
import { repositoryRoot } from "../lib/repository.mjs";

// Each entry reuses an existing check. None needs Postgres or Docker.
const checks = [
  { name: "Camera background URLs", command: ["node", "--experimental-strip-types", "scripts/codegen/camera-background-urls.mjs"] },
  { name: "Camera background URL proof", command: ["node", "--import", "tsx", "--test", "scripts/codegen/camera-background-urls.test.mjs"] },
  { name: "Invite words", command: ["node", "scripts/codegen/invite-words.mjs"] },
  { name: "Recording presentation enums", command: ["node", "scripts/codegen/recording-presentation-enums.mjs"] },
  { name: "Presenting files", command: ["node", "scripts/codegen/presenting-files.mjs"] },
  { name: "Recording render contract", command: ["node", "scripts/codegen/recording-render-contract.mjs"] },
  { name: "Mobile release facts", command: ["node", "scripts/codegen/mobile-release-facts.mjs"] },
  { name: "Mobile sound cues", command: ["node", "--experimental-strip-types", "scripts/codegen/mobile-sound-cues.mjs"] },
  { name: "OpenAPI, SDK, and Sync contract", command: ["pnpm", "run", "check:sdk-generated"] },
  { name: "Dead switches", command: ["node", "scripts/gates/switch-enforcement.mjs"], fix: "enforce the switch or reserve it, as the output says" },
  { name: "Dead switches proof", command: ["node", "--test", "scripts/gates/switch-enforcement.test.mjs"], fix: "see the failing test" },
  { name: "sqlc", command: ["node", "apps/api/scripts/db-generate.mjs", "check"] },
  { name: "Docs search index", command: ["node", "apps/web/scripts/docs-search-index.mjs"] },
  { name: "Observability registry", command: ["node", "scripts/codegen/obs-registry.mjs"] },
  // The coverage graph is generated; this proves every symptom in it still has each link, or is allow-listed.
  { name: "Observability coverage", command: ["node", "scripts/gates/obs-coverage.mjs"] },
  { name: "Observability coverage proof", command: ["node", "--test", "scripts/gates/obs-coverage.test.mjs", "scripts/codegen/obs-registry.test.mjs"] },
];

function run({ name, command, fix }) {
  return new Promise((resolve) => {
    const child = spawnCommand(command[0], command.slice(1), { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ name, fix, ok: false, output: `${error.message}\n` }));
    child.on("close", (code) => resolve({ name, fix, ok: code === 0, output }));
  });
}

const started = Date.now();
const results = await Promise.all(checks.map(run));
const failures = results.filter((result) => !result.ok);

for (const failure of failures) {
  console.error(`\n--- ${failure.name} is out of date ---\n${failure.output.trimEnd()}`);
}
const seconds = ((Date.now() - started) / 1000).toFixed(1);
if (failures.length > 0) {
  const fixes = new Set(failures.map((failure) => failure.fix ?? "pnpm run regen"));
  console.error(`\ncheck:generated failed (${failures.map((failure) => failure.name).join(", ")}). Fix: ${[...fixes].join("; ")}`);
  process.exitCode = 1;
} else {
  console.log(`check:generated passed: ${results.length} checks in ${seconds}s`);
}
