import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { actionPinProblems, openTofuPinProblems } from "./pins.mjs";

const sha = "a".repeat(40);

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "pins-"));
  const all = { ".github/action-pins.json": JSON.stringify({ "actions/checkout": { sha, tag: "v7.0.1" } }), ".github/actions/setup/action.yml": "runs:\n  steps: []\n", ".tool-versions": "opentofu 1.9.0\n", ...files };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

test("an action on a different SHA, an unpinned tag and an action with no pin are all reported", () => {
  const root = repo({
    ".github/workflows/ci.yml": ["steps:", `  - uses: actions/checkout@${sha} # v7.0.1`, "  - uses: actions/checkout@v4", "  - uses: actions/checkout@" + "b".repeat(40) + " # v4", "  - uses: docker/login-action@v3"].join("\n"),
  });
  try {
    assert.deepEqual(actionPinProblems(false, root), [
      `.github/workflows/ci.yml:3 should read: - uses: actions/checkout@${sha} # v7.0.1`,
      `.github/workflows/ci.yml:4 should read: - uses: actions/checkout@${sha} # v7.0.1`,
      ".github/workflows/ci.yml:5 uses docker/login-action, which has no entry in .github/action-pins.json",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--write repoints a drifted action and leaves pinned lines alone", () => {
  const root = repo({ ".github/workflows/ci.yml": `steps:\n  - uses: actions/checkout@v4\n  - uses: actions/checkout@${sha} # v7.0.1\n` });
  try {
    assert.deepEqual(actionPinProblems(true, root), []);
    assert.equal(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"), `steps:\n  - uses: actions/checkout@${sha} # v7.0.1\n  - uses: actions/checkout@${sha} # v7.0.1\n`);
    assert.deepEqual(actionPinProblems(false, root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an OpenTofu version that differs from .tool-versions is reported", () => {
  const root = repo({ ".github/workflows/ci.yml": "steps: []\n", "infra/main.tf": 'terraform {\n  required_version = "= 1.8.0"\n}\n' });
  try {
    assert.deepEqual(openTofuPinProblems(root), ["infra/main.tf requires OpenTofu 1.8.0, .tool-versions pins 1.9.0"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
