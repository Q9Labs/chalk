import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { repositoryRuleErrors } from "./repository-rules.mjs";

function errorsFor(files) {
  const root = mkdtempSync(join(tmpdir(), "chalk-repository-rules-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return repositoryRuleErrors(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const lines = (count) => `${Array.from({ length: count }, () => "0").join("\n")}\n`;

test("a hand-written fixture over 250 lines fails and one at the cap passes", () => {
  assert.deepEqual(errorsFor({ "observability/fixtures/a.code/positive.json": lines(250) }), []);
  const errors = errorsFor({ "observability/fixtures/a.code/positive.json": lines(260) });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /fixture-line-cap/u);
});

test("a chain hand-off file written by a test is not held to the cap", () => {
  assert.deepEqual(errorsFor({ "observability/fixtures/a.code/chain/rows.json": lines(400) }), []);
});

test("a browser test that reads the local seed must say @localOnly", () => {
  const read = 'const seed = JSON.parse(await readFile(".private/chalk-dev/seed.json", "utf8"));\n';
  const errors = errorsFor({ "tests/needs-seed.e2e.ts": read });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /local-only-e2e-tag/u);
  assert.deepEqual(errorsFor({ "tests/tagged.e2e.ts": `// @localOnly -- needs the dev stack\n${read}` }), []);
  assert.deepEqual(errorsFor({ "tests/plain.e2e.ts": "export {};\n" }), []);
});
