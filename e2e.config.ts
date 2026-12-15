import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { webMediaFixture } from "./scripts/web-proof/media.mjs";
import { devices } from "playwright";
import ports from "./scripts/dev/ports.json";

const engine = web({ viewport: { width: 1440, height: 960 }, initScripts: [webMediaFixture(1, { permission: "granted" })] });
const ipad = devices["iPad Pro 11"];
const webkitEngine = web({ browser: "webkit", viewport: ipad.viewport, userAgent: ipad.userAgent, initScripts: [webMediaFixture(1, { permission: "granted" })] });

export default {
  tests: ["tests/call.e2e.ts", "tests/board.e2e.ts", "tests/board-files.e2e.ts", "tests/pre-join.e2e.ts", "tests/presenting.e2e.ts", "tests/agent-cards.e2e.ts"],
  targets: [
    { name: "web", engine, app: { url: process.env.CHALK_PROOF_WEB_URL ?? `http://localhost:${ports.web}` } },
    ...(process.env.CHALK_PROOF_WEBKIT === "1" ? [{ name: "webkit-ipad", engine: webkitEngine, app: { url: process.env.CHALK_PROOF_WEB_URL ?? `http://localhost:${ports.web}` } }] : []),
  ],
  workers: 1,
  retries: 0,
  timeout: 240_000,
  cleanupTimeout: 30_000,
  output: ".private/web-proof/e2e",
  trace: "off",
  video: "off",
} satisfies E2EConfig;
