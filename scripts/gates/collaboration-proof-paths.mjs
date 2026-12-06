// Local board and annotation proofs load the web build through the dashboard fixture.
export const collaborationProofPaths = [
  "tests/board.e2e.ts",
  "tests/agent-cards.e2e.ts",
  "sdks/typescript/client/src/agents",
  "sdks/typescript/react/src/components/agent-cards",
  "apps/sync/lib/chalk_sync/agent_cards",
  "e2e.config.ts",
  "apps/web/tests/screen-annotation.e2e.ts",
  "apps/web/e2e.annotation.config.ts",
  "scripts/web-proof",
  "apps/web/tests/dashboard/browser-fixture.mjs",
  "apps/web/tests/dashboard/real-engine.sh",
  "scripts/gates/with-postgres.sh",
];
