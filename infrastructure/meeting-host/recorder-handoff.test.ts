import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { script, temporary } from "./handoff-fixtures.ts";

const recorderVolumes = ["chalk-recorder-issuer", "chalk-recorder-capture", "chalk-recorder-render"];

// A fake host for the recorder handoff: Podman volumes are directories, the S3 bucket is a directory shared between hosts,
// and install, chgrp and runuser act as the current user. IMPORT_FAILS names a volume whose import from the export fails;
// putting back the host's own copy still works. IMPORT_BROKEN fails every import.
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
    install: 'eval p=\\${$#}; mkdir -p "$p"',
    aws: `eval src=\\\${$(($# - 1))}; eval dst=\\\${$#}; src=$(echo "$src" | sed "s|^s3://|${bucket}/|"); dst=$(echo "$dst" | sed "s|^s3://|${bucket}/|"); mkdir -p "$(dirname "$dst")"; cp "$src" "$dst"`,
    podman: [
      `v="${store}"; [ "$1" = volume ] || exit 2; shift`,
      'case "$1" in',
      '  exists) [ -d "$v/$2" ] ;;',
      '  export) [ -d "$v/$4" ] || { echo "no such volume: $4" >&2; exit 125; }; tar -C "$v/$4" -cf "$3" . ;;',
      '  rm) [ -d "$v/$2" ] && rm -rf "$v/$2" ;;',
      '  create) mkdir "$v/$2" ;;',
      '  import) [ -n "$IMPORT_BROKEN" ] && exit 125; case "$3" in */replaced-*) ;; *) [ "$2" = "$IMPORT_FAILS" ] && { echo "import failed: $2" >&2; exit 125; } ;; esac; tar -C "$v/$2" -xf "$3" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const handoffRoot = join(root, "handoff");
  return {
    run: (name: string, from: string, importFails = "", broken = false) =>
      spawnSync("sh", ["-c", script(name).replaceAll("HANDOFF_BUCKET", "bucket").replaceAll("HANDOFF_FROM", from)], {
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, CHALK_HANDOFF_ROOT: handoffRoot, IMPORT_FAILS: importFails, IMPORT_BROKEN: broken ? "1" : "" },
      }),
    state: () =>
      Object.fromEntries(
        readdirSync(store)
          .sort()
          .map((volume) => [volume, readFileSync(join(store, volume, "state"), "utf8")]),
      ),
    incomplete: () => existsSync(join(handoffRoot, "import-incomplete")),
  };
}

const bucketDir = () => temporary("meeting-bucket-");

const own = (label: string) => Object.fromEntries(recorderVolumes.map((volume) => [volume, `${label} ${volume}`]));

test("the recorder state moves from one host to another, and the destination's own volumes are kept as copies", () => {
  const bucket = bucketDir();
  const aws = recorderHost(bucket, own("aws"));
  const exported = aws.run("export-recorder-state", "aws");
  assert.equal(exported.status, 0, exported.stdout + exported.stderr);
  const droplet = recorderHost(bucket, {});
  const imported = droplet.run("import-recorder-state", "aws");
  assert.equal(imported.status, 0, imported.stdout + imported.stderr);
  assert.match(imported.stdout, /^imported$/m);
  assert.deepEqual(droplet.state(), aws.state());
  assert.equal(droplet.incomplete(), false);
});

test("a droplet whose import never ran exports nothing, so a rollback leaves AWS's own volumes in place", () => {
  const bucket = bucketDir();
  const droplet = recorderHost(bucket, {});
  const exported = droplet.run("export-recorder-state", "do");
  assert.equal(exported.status, 1);
  assert.match(exported.stdout, /no recorder state to export: chalk-recorder-issuer is missing/);
  assert.equal(existsSync(join(bucket, "bucket", "meeting-handoff", "do")), false, "nothing reaches the bucket");
  // The runbook then skips the import and unfences AWS; had it run, the import finds no export and changes nothing.
  const aws = recorderHost(bucket, own("aws"));
  assert.equal(aws.run("import-recorder-state", "do").status, 1);
  assert.deepEqual(aws.state(), own("aws"));
});

test("a failed import puts every volume back, and a host left half-imported refuses to export", () => {
  const bucket = bucketDir();
  assert.equal(recorderHost(bucket, own("droplet")).run("export-recorder-state", "do").status, 0);
  const aws = recorderHost(bucket, own("aws"));
  const failed = aws.run("import-recorder-state", "do", "chalk-recorder-capture");
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /own recorder volumes are restored/);
  assert.deepEqual(aws.state(), own("aws"));
  assert.equal(aws.incomplete(), false);

  // A droplet whose first import fails ends with no volumes, as before it.
  const fresh = recorderHost(bucket, {});
  const broken = fresh.run("import-recorder-state", "do", "chalk-recorder-render");
  assert.equal(broken.status, 1);
  assert.deepEqual(fresh.state(), {}, "volumes that did not exist before the import are removed again");
  assert.equal(fresh.incomplete(), false);

  // When even the restore fails, the host keeps a marker, and its mixed state never leaves it.
  const stuck = recorderHost(bucket, own("aws"));
  const lost = stuck.run("import-recorder-state", "do", "", true);
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /the restore failed too: the saved volumes are .*replaced-\*\.tar/);
  assert.equal(stuck.incomplete(), true);
  const refused = stuck.run("export-recorder-state", "aws");
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /never finished, so its recorder state is not authoritative/);
});

test("the recorder handoff moves all three volumes through files the chalk user can write, filled in only by the operator", () => {
  for (const name of ["export-recorder-state", "import-recorder-state"]) {
    const body = script(name);
    for (const volume of ["chalk-recorder-issuer", "chalk-recorder-capture", "chalk-recorder-render"]) assert.ok(body.includes(volume), `${name} misses ${volume}`);
    assert.ok(body.includes("s3://HANDOFF_BUCKET/meeting-handoff/HANDOFF_FROM/"));
    // Rootless Podman reopens /dev/stdout as the chalk user, so a root-owned redirect target fails; every export names its
    // file in chalk's own work directory.
    assert.doesNotMatch(body, /volume export "\$v" >/);
    assert.match(body, /volume export --output "\$work\//);
    // Root never chowns, uploads or hashes a path chalk can replace: archives live in a root-owned directory, and root reads
    // chalk's work files only through a process running as chalk.
    assert.match(body, /install -d -m 0750 -o root -g "\$gid" "\$dir"/);
    assert.match(body, /runuser -u chalk -- cat "\$work\/\$1" > "\$dir\/\$2"/);
    assert.doesNotMatch(body, /chown/);
    assert.equal(spawnSync("sh", ["-n", "-c", body]).status, 0, `${name} does not parse`);
  }
  assert.match(script("import-recorder-state"), /take "\$v\.tar" "replaced-\$v\.tar"/);
  // The import checks the export's sums before it touches a volume.
  const imported = script("import-recorder-state");
  assert.ok(imported.indexOf("sha256sum -c SHA256SUMS") < imported.indexOf("volume rm"));
});
