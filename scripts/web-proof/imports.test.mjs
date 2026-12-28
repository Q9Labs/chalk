import assert from "node:assert/strict";
import { glob } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { build } = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url))("esbuild");

// A name one proof script imports from another and no longer finds stops the proof before it starts, and only the nightly cut would show it.
test("every proof script finds the names it imports", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const entryPoints = await Array.fromAsync(glob("{prod-proof,web-proof}/*.mjs", { cwd: root, exclude: ["**/*.test.mjs"] }));
  assert.ok(entryPoints.includes("web-proof/run.mjs"));
  await build({ absWorkingDir: root, entryPoints, bundle: true, packages: "external", external: ["../../sdks/*"], platform: "node", format: "esm", outdir: "unused", write: false, logLevel: "silent" });
});
