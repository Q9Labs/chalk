import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { rendererBinding } from "./deploy-managed-release.mjs";

test("renderer binding does not depend on dispatcher configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "renderer-binding-"));
  try {
    await writeFile(join(directory, "release.json"), "{}");
    await writeFile(join(directory, "release.media.json"), "{}");
    const calls = [];
    const result = await rendererBinding({
      commandRunner: async (command) => {
        calls.push(command);
        return { stdout: JSON.stringify({ action: "renderer-not-bootstrapped", verified: false }) };
      },
      options: { manifestPath: join(directory, "release.json"), environment: "production", region: "ap-southeast-1" },
      dryRun: true,
    });
    assert.equal(result.action, "renderer-not-bootstrapped");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.includes("--config-parameter"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
