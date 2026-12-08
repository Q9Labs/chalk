// @ts-check
// A tenant is named by its whole name only, so a positional tenant never widens a check to another tenant whose name contains it,
// and two tenants of one name are listed rather than checked together.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { run } from "../diagnose.mjs";

/** Runs diagnose over the 18 Nov world with one more tenant. @param {string} name @param {readonly string[]} args */
async function withTenant(name, args) {
  const dir = mkdtempSync(join(tmpdir(), "diagnose-tenant-"));
  const world = join(dir, "world.mjs");
  writeFileSync(
    world,
    `import { nov18 } from ${JSON.stringify(new URL("../fixtures/nov18.mjs", import.meta.url).href)};
export default function world() {
  const w = nov18();
  w.tenants.push({ id: "0c000000-0000-4000-8000-0000000000ee", name: ${JSON.stringify(name)}, tz: "UTC" });
  return w;
}
`,
  );
  try {
    return await run([...args, "--fixture", world]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a positional tenant", () => {
  it("checks the tenant whose whole name it is, never one whose name only contains it", async () => {
    const { out } = await withTenant("Global TH", ["check", "TH", "2026-11-18"]);
    assert.match(out, /^check tenant=TH date=2026-11-18 /u, out);
  });

  it("lists two tenants of one name instead of checking both", async () => {
    const { out } = await withTenant("th", ["check", "TH", "2026-11-18"]);
    assert.match(out, /^resolve "TH" matched=2 /u, out);
  });

  it("checks the one --tenant names when two tenants share the name", async () => {
    const { out } = await withTenant("th", ["check", "TH", "2026-11-18", "--tenant", "ten_1f0c"]);
    assert.match(out, /^check tenant=TH date=2026-11-18 /u, out);
  });
});
