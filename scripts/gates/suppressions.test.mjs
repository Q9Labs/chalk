import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { countSuppressions, directoryOf, expiredIgnores, findSuppressions, lowered, suppressionProblems } from "./suppressions.mjs";

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "suppressions-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

const withRepo = (files, check) => {
  const root = repo(files);
  try {
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("a count lives under the first two path segments", () => {
  assert.equal(directoryOf("sdks/typescript/react/src/a.tsx"), "sdks/typescript");
  assert.equal(directoryOf("tests/a.e2e.ts"), "tests");
  assert.equal(directoryOf("README"), "README");
});

test("every kind of suppression comment is found, and a string that only names one is not", () => {
  withRepo(
    {
      "apps/web/a.ts": '// ast-grep-ignore: rule -- why\n// fallow-ignore-next-line complexity -- why\n/* eslint-disable -- why */\n// oxlint-disable-next-line x -- why\nconst text = "// fallow-ignore-file complexity";\n',
      "apps/sync/a.ex": "# comment\n# credo:disable-for-next-line Credo.Check.X\nx()\n",
      "docs/notes.md": "// fallow-ignore-file complexity\n",
      "apps/web/routeTree.gen.ts": "/* eslint-disable */\n",
    },
    (root) => {
      const found = findSuppressions(root);
      assert.deepEqual(found.map((entry) => `${entry.file}:${entry.lineNumber}:${entry.kind}`).sort(), ["apps/sync/a.ex:2:credo:disable", "apps/web/a.ts:1:ast-grep-ignore", "apps/web/a.ts:2:fallow-ignore", "apps/web/a.ts:3:eslint-disable", "apps/web/a.ts:4:oxlint-disable"]);
      assert.deepEqual(suppressionProblems({ "ast-grep-ignore": { "apps/web": 1 }, "fallow-ignore": { "apps/web": 1 }, "eslint-disable": { "apps/web": 1 }, "oxlint-disable": { "apps/web": 1 }, "credo:disable": { "apps/sync": 1 } }, found, root), []);
    },
  );
});

test("a suppression with no reason is reported, and credo takes its reason from the line above", () => {
  withRepo({ "apps/web/a.ts": "// fallow-ignore-next-line complexity\n// eslint-disable-next-line x -- \n", "apps/sync/a.ex": "# credo:disable-for-next-line Credo.Check.X\n\n# a reason\n# credo:disable-for-next-line Credo.Check.Y\n" }, (root) => {
    const found = findSuppressions(root);
    const baseline = { "fallow-ignore": { "apps/web": 1 }, "eslint-disable": { "apps/web": 1 }, "credo:disable": { "apps/sync": 2 } };
    assert.deepEqual(suppressionProblems(baseline, found, root), [
      "apps/sync/a.ex:1: credo:disable has no reason; put the reason in a comment on the line above.",
      "apps/web/a.ts:1: fallow-ignore has no reason; end it with ` -- <why this check is wrong here>`.",
      "apps/web/a.ts:2: eslint-disable has no reason; end it with ` -- <why this check is wrong here>`.",
    ]);
  });
});

test("a new suppression in a directory with no allowance, or past its count, fails", () => {
  withRepo({ "sdks/typescript/a.tsx": "// ast-grep-ignore: r -- why\n// ast-grep-ignore: r -- why\n", "apps/web/a.ts": "// ast-grep-ignore: r -- why\n" }, (root) => {
    const found = findSuppressions(root);
    assert.deepEqual(suppressionProblems({ "ast-grep-ignore": { "sdks/typescript": 1 } }, found, root), [
      "ast-grep-ignore in apps/web rose from 0 to 1. Fix the code the check flagged instead of suppressing it.",
      "ast-grep-ignore in sdks/typescript rose from 1 to 2. Fix the code the check flagged instead of suppressing it.",
    ]);
  });
});

test("the baseline only lowers", () => {
  withRepo({ "apps/web/a.ts": "// ast-grep-ignore: r -- why\n" }, (root) => {
    const found = findSuppressions(root);
    assert.deepEqual(countSuppressions(found)["ast-grep-ignore"], { "apps/web": 1 });
    assert.deepEqual(lowered({ "ast-grep-ignore": { "apps/web": 3 } }, found)["ast-grep-ignore"], { "apps/web": 1 });
    assert.deepEqual(lowered({ "ast-grep-ignore": { "apps/web": 0 } }, found)["ast-grep-ignore"], { "apps/web": 0 });
  });
});

test("an ignoreUntil date in the past fails and today or later holds", () => {
  withRepo({ "osv-scanner.toml": '[[IgnoredVulns]]\nid = "A"\nignoreUntil = 2026-11-28\n\n[[IgnoredVulns]]\nid = "B"\nignoreUntil = 2026-12-09\n\n[[IgnoredVulns]]\nid = "C"\nignoreUntil = 2027-01-08\n' }, (root) => {
    assert.deepEqual(expiredIgnores(root, "2026-12-09"), ["osv-scanner.toml:3: ignoreUntil 2026-11-28 has passed. Re-check the advisory, then renew the date with a dated note or delete the ignore."]);
  });
});
