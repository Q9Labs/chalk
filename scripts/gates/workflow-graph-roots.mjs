// The workflow-graph lane selects on these paths, and every test it runs reads only paths under them (chalk-gate-plan.test.mjs checks that).
export const workflowGraphRoots = [
  ".github/workflows",
  ".github/actions",
  "features/scorecard",
  "scripts/deploy",
  "scripts/prod-proof",
  "apps/mobile/scripts/release",
  "scripts/gates/chalk-gate-plan.mjs",
  "scripts/gates/workflow-graph-roots.mjs",
  "scripts/releases/live_calls.py",
  "scripts/releases/promote_refusal.py",
  "infrastructure/sfu/deploy",
  "infrastructure/uptime-worker/src/daily-check.ts",
];
