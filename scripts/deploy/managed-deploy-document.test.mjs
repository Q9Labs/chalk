import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../lib/hash.mjs";

const documentPath = new URL("../../infrastructure/managed-episode/ssm/chalk-managed-episode-deploy.json", import.meta.url);
const controllerPath = "controller/chalk-deployment-controller";
const commands = JSON.parse(readFileSync(documentPath, "utf8")).mainSteps[0].inputs.runCommand;

// Stands in for the release's controller. Like the real one, it runs another program from the unpacked source.
const controller = `#!/usr/bin/env bash
source_root="\${@: -1}"
"$source_root/infrastructure/managed-episode/scripts/render-runtime" || exit
exit "\${CONTROLLER_STATUS:-0}"
`;

function program(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function release(root) {
  const source = join(root, "chalk-release/infrastructure/managed-episode");
  mkdirSync(join(source, "controller"), { recursive: true });
  mkdirSync(join(source, "scripts"));
  writeFileSync(join(source, controllerPath), controller);
  program(join(source, "scripts/render-runtime"), "#!/usr/bin/env bash\necho rendered\n");
  const archive = join(root, "source.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", archive, "--owner=0", "--group=0", "-C", root, "chalk-release"]).status, 0);
  mkdirSync(join(root, "bin"));
  program(join(root, "bin/curl"), `#!/usr/bin/env bash\nwhile [[ "$1" != --output ]]; do shift; done\ncp "${archive}" "$2"\n`);
}

// Runs the document's own commands in a private mount namespace, so the test host's /run is untouched.
function deploy(runOptions, environment = {}) {
  const root = mkdtempSync(join(tmpdir(), "managed-deploy-document-"));
  try {
    release(root);
    program(join(root, "document"), commands.join("\n"));
    program(join(root, "host"), `#!/usr/bin/env bash\nmount -t tmpfs -o ${runOptions} tmpfs /run || exit 99\n"${root}/document"\nstatus=$?\necho "folders left: $(ls -A /run | grep -c chalk-ssm), mounts left: $(grep -c chalk-ssm /proc/self/mounts)"\nexit "$status"\n`);
    const variables = {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      SSM_SourceRevision: "a".repeat(40),
      SSM_ManifestBase64: Buffer.from(JSON.stringify({ runtime_artifacts: { [controllerPath]: sha256(controller) } })).toString("base64"),
      SSM_ReleaseId: "release",
      SSM_Environment: "nightly",
      SSM_AwsRegion: "ap-southeast-1",
      SSM_ParameterPrefix: "/chalk/nightly/managed-episode",
      SSM_RequestId: "request",
      SSM_RequestedAt: "2026-01-01T00:00:00Z",
      SSM_ControllerVersion: "2",
      SSM_AdoptExistingRelease: "false",
      SSM_ExcludedSecrets: "[]",
      ...environment,
    };
    const run = ["env", ...Object.entries(variables).map(([name, value]) => `${name}=${value}`), join(root, "host")];
    // GitHub's runners forbid a mount namespace to a plain user and allow sudo; a developer's machine is the other way round.
    const plain = spawnSync("unshare", ["--map-root-user", "--mount", "true"]).status === 0;
    const [command, ...args] = plain ? ["unshare", "--map-root-user", "--mount", ...run] : ["sudo", "-n", "unshare", "--mount", ...run];
    return spawnSync(command, args, { encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const linux = { skip: process.platform !== "linux" && "needs Linux mount namespaces" };

for (const [host, runOptions] of [
  ["mounts /run noexec", "mode=755,nosuid,nodev,noexec"],
  ["allows programs in /run", "mode=755,nosuid,nodev"],
]) {
  test(`a host that ${host} runs the release's programs and keeps nothing behind`, linux, () => {
    const result = deploy(runOptions);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "rendered\nfolders left: 0, mounts left: 0\n");
  });
}

test("a failed deploy keeps the controller's exit code and leaves nothing behind", linux, () => {
  const result = deploy("mode=755,nosuid,nodev,noexec", { CONTROLLER_STATUS: "7" });
  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stdout, /folders left: 0, mounts left: 0/);
});
