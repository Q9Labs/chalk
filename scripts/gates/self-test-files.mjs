// The tests the self-test task runs, one per line in alphabetical order, so two pull requests that each add a test do not
// edit the same line of the planner.
export const selfTestFiles = [
  "features/scorecard/metric-registry.test.mjs",
  "scripts/gates/analysis.test.mjs",
  "scripts/gates/ast-grep.test.mjs",
  "scripts/gates/chalk-gate-plan-narrow.test.mjs",
  "scripts/gates/chalk-gate-plan-queue.test.mjs",
  "scripts/gates/chalk-gate-plan-release.test.mjs",
  "scripts/gates/chalk-gate-plan.test.mjs",
  "scripts/gates/ci-timings.test.mjs",
  "scripts/gates/command-batches.test.mjs",
  "scripts/gates/feature-map.test.mjs",
  "scripts/gates/gate-plan-once.test.mjs",
  "scripts/gates/mock-calls.test.mjs",
  "scripts/gates/pins.test.mjs",
  "scripts/gates/ratchets.test.mjs",
  "scripts/gates/references.test.mjs",
  "scripts/gates/repository-rules.test.mjs",
  "scripts/gates/select-leak-shards.test.mjs",
  "scripts/gates/suppressions.test.mjs",
  "scripts/lib/platform.test.mjs",
  "scripts/test/no-network.test.mjs",
];
