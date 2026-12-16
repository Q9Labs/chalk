import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bounded, script, temporary, hostTest } from "./handoff-fixtures.ts";

const recorderVolumes = ["chalk-recorder-issuer", "chalk-recorder-capture", "chalk-recorder-render"];

// A fake host for the recorder handoff: Podman volumes are directories, the S3 bucket is a directory shared between hosts,
// and install, chgrp and runuser act as the current user. IMPORT_FAILS names a volume whose import fails.
function recorderHost(bucket: string, volumes: Record<string, string>) {
  const root = temporary("meeting-recorder-");
  const bin = join(root, "bin");
  const store = join(root, "volumes");
  mkdirSync(bin);
  mkdirSync(store);
  for (const [volume, content] of Object.entries(volumes)) {
    mkdirSync(join(store, volume));
    writeFileSync(join(store, volume, "state"), content);
  }
  const stubs: Record<string, string> = {
    runuser: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
    id: "echo 1001",
    chgrp: "true",
    // Only the unit named in RUNNING is active.
    systemctl: '[ "$1" = --user ] && shift; [ "$1" = is-active ] || exit 2; [ "$2" = --quiet ] && shift; [ "$2" = "$RUNNING" ]',
    install: 'eval p=\\${$#}; mkdir -p "$p"',
    aws: `eval src=\\\${$(($# - 1))}; eval dst=\\\${$#}; src=$(echo "$src" | sed "s|^s3://|${bucket}/|"); dst=$(echo "$dst" | sed "s|^s3://|${bucket}/|"); mkdir -p "$(dirname "$dst")"; cp "$src" "$dst"`,
    podman: [
      `v="${store}"; [ "$1" = volume ] || exit 2; shift`,
      'case "$1" in',
      '  exists) [ -d "$v/$2" ] ;;',
      '  export) [ -d "$v/$4" ] || { echo "no such volume: $4" >&2; exit 125; }; tar -C "$v/$4" -cf "$3" . ;;',
      '  rm) [ -d "$v/$2" ] && rm -rf "$v/$2" ;;',
      '  create) mkdir "$v/$2" ;;',
      '  import) [ "$2" = "$IMPORT_FAILS" ] && { echo "import failed: $2" >&2; exit 125; }; tar -C "$v/$2" -xf "$3" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    run: (name: string, importFails = "", running = "") =>
      spawnSync("sh", ["-c", script(name).replaceAll("HANDOFF_BUCKET", "bucket")], {
        ...bounded,
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, CHALK_HANDOFF_ROOT: join(root, "handoff"), IMPORT_FAILS: importFails, RUNNING: running },
      }),
    state: () =>
      Object.fromEntries(
        readdirSync(store)
          .sort()
          .map((volume) => [volume, readFileSync(join(store, volume, "state"), "utf8")]),
      ),
  };
}

const own = (label: string) => Object.fromEntries(recorderVolumes.map((volume) => [volume, `${label} ${volume}`]));

// AWS with its recorder state, and the S3 bucket holding its export.
const exportedFromAws = () => {
  const bucket = temporary("meeting-bucket-");
  const aws = recorderHost(bucket, own("aws"));
  const exported = aws.run("export-recorder-state");
  assert.equal(exported.status, 0, exported.stdout + exported.stderr);
  return { aws, bucket };
};

hostTest("the recorder state moves from AWS to the droplet and stays on AWS untouched", () => {
  const { aws, bucket } = exportedFromAws();
  const droplet = recorderHost(bucket, {});
  const imported = droplet.run("import-recorder-state");
  assert.equal(imported.status, 0, imported.stdout + imported.stderr);
  assert.match(imported.stdout, /^imported$/m);
  assert.deepEqual(droplet.state(), own("aws"));
  // A rollback restarts AWS on these same volumes.
  assert.deepEqual(aws.state(), own("aws"));
});

hostTest("the export moves all three volumes or nothing", () => {
  const bucket = temporary("meeting-bucket-");
  const partial = recorderHost(bucket, { "chalk-recorder-issuer": "aws issuer" });
  const exported = partial.run("export-recorder-state");
  assert.equal(exported.status, 1);
  assert.match(exported.stdout, /no recorder state to export: chalk-recorder-capture is missing/);
  assert.equal(existsSync(join(bucket, "bucket")), false, "nothing reaches the bucket");
});

hostTest("a failed import removes only the volumes it created, so the droplet is left as it was", () => {
  const { bucket } = exportedFromAws();
  const droplet = recorderHost(bucket, {});
  const failed = droplet.run("import-recorder-state", "chalk-recorder-capture");
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /removed the volumes this import created/);
  assert.deepEqual(droplet.state(), {});
  // The droplet is again empty, so the import can simply run again.
  assert.equal(droplet.run("import-recorder-state").status, 0);
  assert.deepEqual(droplet.state(), own("aws"));
});

hostTest("the import refuses a host that already has recorder state and changes nothing on it", () => {
  const { bucket } = exportedFromAws();
  const droplet = recorderHost(bucket, { "chalk-recorder-render": "droplet render" });
  const refused = droplet.run("import-recorder-state");
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /chalk-recorder-render already exists/);
  assert.deepEqual(droplet.state(), { "chalk-recorder-render": "droplet render" });
});

hostTest("clearing a rolled-back droplet removes its stale recorder volumes so a later import can fill it, but never while a recorder runs", () => {
  const { bucket } = exportedFromAws();
  const droplet = recorderHost(bucket, own("droplet"));
  const refused = droplet.run("clear-recorder-state", "", "chalk-recorder-issuer.service");
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /chalk-recorder-issuer\.service is running: fence this host first/);
  assert.deepEqual(droplet.state(), own("droplet"));

  const cleared = droplet.run("clear-recorder-state");
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  assert.deepEqual(droplet.state(), {});
  assert.equal(droplet.run("import-recorder-state").status, 0);
  assert.deepEqual(droplet.state(), own("aws"));
});

hostTest("the recorder handoff moves all three volumes through files the chalk user can write, filled in only by the operator", () => {
  for (const name of ["export-recorder-state", "import-recorder-state"]) {
    const body = script(name);
    for (const volume of recorderVolumes) assert.ok(body.includes(volume), `${name} misses ${volume}`);
    assert.ok(body.includes("s3://HANDOFF_BUCKET/meeting-handoff/aws/"));
    // Rootless Podman reopens /dev/stdout as the chalk user, so a root-owned redirect target fails; the export names its
    // file in chalk's own work directory.
    assert.doesNotMatch(body, /volume export "\$v" >/);
    // Root never chowns, uploads or hashes a path chalk can replace: archives live in a root-owned directory.
    assert.match(body, /install -d -m 0750 -o root -g "\$gid" "\$dir"/);
    assert.doesNotMatch(body, /chown/);
    assert.doesNotMatch(body, /volume rm "\$v"/, `${name} never removes a volume it did not create`);
    assert.equal(spawnSync("sh", ["-n", "-c", body], bounded).status, 0, `${name} does not parse`);
  }
  const exported = script("export-recorder-state");
  assert.match(exported, /volume export --output "\$work\//);
  // Root reads chalk's work files only through a process running as chalk.
  assert.match(exported, /runuser -u chalk -- cat "\$work\/\$1" > "\$dir\/\$2"/);
  // The import checks the export's sums before it creates a volume.
  const imported = script("import-recorder-state");
  assert.ok(imported.indexOf("sha256sum -c SHA256SUMS") < imported.indexOf("volume create"));
});
