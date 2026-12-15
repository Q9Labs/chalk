import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const handoff = new URL("./handoff/", import.meta.url).pathname;
const script = (name: string) => (JSON.parse(readFileSync(join(handoff, `${name}.json`), "utf8")) as { commands: string[] }).commands.join("\n");

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const runtime = "chalk-api.service chalk-sync.service chalk-cloudflared.service chalk-redis.service";

// A fake host: runuser runs its command as is, and systemctl keeps each unit's state in a file, refusing to stop the
// unit named in STUCK. Units in `installed` exist as root units; the runtime files under /run exist unless `runFiles` is false.
function host(units: Record<string, string>, options: { installed?: string[]; runFiles?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "meeting-handoff-"));
  roots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  const run = join(root, "run");
  mkdirSync(bin);
  mkdirSync(state);
  mkdirSync(join(run, "release"), { recursive: true });
  if (options.runFiles ?? true) writeFileSync(join(run, "release", "release-manifest.json"), "{}");
  const installed = (options.installed ?? ["chalk-runtime-restore.service", "chalk-sfu-window-controller.service"]).join(" ");
  const systemctl = [
    `d="${state}"; log="${root}/log"; [ "$1" = --user ] && shift`,
    'case "$1" in',
    '  stop) [ "$2" = "$STUCK" ] && exit 1; rm -f "$d/$2" ;;',
    `  start) echo "start $2" >> "$log"; for u in ${runtime}; do echo active > "$d/$u"; done ;;`,
    '  is-active) quiet=""; [ "$2" = --quiet ] && quiet=1 && shift; if [ -e "$d/$2" ]; then s=$(cat "$d/$2"); else s=inactive; fi; [ -z "$quiet" ] && echo "$s"; [ "$s" = active ] ;;',
    // Like systemd, disabling a unit file that does not exist fails.
    `  disable) unit="$2"; [ "$2" = --now ] && unit="$3"; case " ${installed} " in *" $unit "*) ;; *) exit 1 ;; esac; echo "disable $*" >> "$log"; [ "$2" = --now ] && [ "$3" != "$STUCK" ] && rm -f "$d/$3"; true ;;`,
    '  enable) echo "enable $*" >> "$log"; [ "$2" = --now ] && echo active > "$d/$3"; true ;;',
    `  cat) case " ${installed} " in *" $2 "*) true ;; *) false ;; esac ;;`,
    "  *) exit 2 ;;",
    "esac",
  ].join("\n");
  const stubs: Record<string, string> = { runuser: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"', id: "echo 1001", systemctl };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const [unit, value] of Object.entries(units)) writeFileSync(join(state, unit), `${value}\n`);
  return {
    run: (name: string, stuck = "") => spawnSync("sh", ["-c", script(name)], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, STUCK: stuck, CHALK_RUN_ROOT: run } }),
    active: () => readdirSync(state).sort(),
    log: () => (existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8") : ""),
  };
}

const serving = Object.fromEntries(["chalk-api.service", "chalk-cloudflared.service", "chalk-recorder-issuer.service", "chalk-redis.service", "chalk-runtime-watchdog.timer", "chalk-sfu-window-controller.service", "chalk-sync.service"].map((unit) => [unit, "active"]));

test("the fence stops every unit, the connector included, and an in-flight boot restore", () => {
  const fake = host({ ...serving, "chalk-runtime-restore.service": "activating" });
  const fenced = fake.run("fence");
  assert.equal(fenced.status, 0, fenced.stdout + fenced.stderr);
  assert.match(fenced.stdout, /^fenced$/m);
  assert.deepEqual(fake.active(), []);
  assert.match(fake.log(), /disable --now chalk-runtime-restore\.service/);
});

test("the fence fails while a unit is still running or still starting", () => {
  for (const value of ["active", "activating"]) {
    const fake = host({ ...serving, "chalk-cloudflared.service": value });
    const fenced = fake.run("fence", "chalk-cloudflared.service");
    assert.equal(fenced.status, 1);
    assert.match(fenced.stdout, /still running: chalk-cloudflared\.service/);
    assert.doesNotMatch(fenced.stdout, /^fenced$/m);
  }
});

test("the fence works on a droplet whose first deploy failed before it installed the boot restore", () => {
  const fake = host({ "chalk-api.service": "active", "chalk-cloudflared.service": "active" }, { installed: [] });
  const fenced = fake.run("fence");
  assert.equal(fenced.status, 0, fenced.stdout + fenced.stderr);
  assert.deepEqual(fake.active(), []);
});

test("unfencing starts the installed runtime and turns the boot restore back on", () => {
  const fake = host({});
  const unfenced = fake.run("unfence");
  assert.equal(unfenced.status, 0, unfenced.stdout + unfenced.stderr);
  assert.match(unfenced.stdout, /^unfenced$/m);
  assert.match(fake.log(), /enable chalk-runtime-restore\.service/);
  assert.match(fake.log(), /start chalk-runtime\.target/);
  assert.ok(fake.active().includes("chalk-cloudflared.service"));
  assert.ok(fake.active().includes("chalk-sfu-window-controller.service"));
});

test("unfencing after a reboot runs the boot restore, because the runtime files under /run are gone", () => {
  const fake = host({}, { runFiles: false });
  const unfenced = fake.run("unfence");
  assert.equal(unfenced.status, 0, unfenced.stdout + unfenced.stderr);
  assert.match(fake.log(), /start chalk-runtime-restore\.service/);
  assert.doesNotMatch(fake.log(), /start chalk-runtime\.target/);
});

test("pausing the window controller stops it and keeps it off, and fails unless it is really down", () => {
  const fake = host({ "chalk-sfu-window-controller.service": "active" });
  const paused = fake.run("pause-sfu-window");
  assert.equal(paused.status, 0, paused.stdout + paused.stderr);
  assert.match(paused.stdout, /^window controller paused$/m);
  assert.match(fake.log(), /disable --now chalk-sfu-window-controller\.service/);
  assert.deepEqual(fake.active(), []);

  const stuck = host({ "chalk-sfu-window-controller.service": "active" }).run("pause-sfu-window", "chalk-sfu-window-controller.service");
  assert.equal(stuck.status, 1);
  assert.match(stuck.stdout, /still running: chalk-sfu-window-controller\.service/);

  // A host with no controller cannot prove nothing else creates window nodes, so the pause refuses rather than passing.
  const missing = host({}, { installed: [] }).run("pause-sfu-window");
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /no window controller on this host/);
});

test("resuming the window controller turns it back on and fails unless it runs", () => {
  const fake = host({});
  const resumed = fake.run("resume-sfu-window");
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.match(fake.log(), /enable --now chalk-sfu-window-controller\.service/);
  assert.ok(fake.active().includes("chalk-sfu-window-controller.service"));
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

// A repository where the credentials-file provider arrives in the middle commit.
function history() {
  const root = mkdtempSync(join(tmpdir(), "meeting-baseline-"));
  roots.push(root);
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  const commit = (path: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), path);
    git("add", "-A");
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  const before = commit("README.md");
  commit("apps/api/internal/adapters/aws/awsidentity/identity.go");
  const after = commit("later.txt");
  const check = (manifest: Record<string, unknown>) => {
    writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
    return spawnSync(join(handoff, "check-baseline"), ["manifest.json"], { cwd: root, encoding: "utf8", env: { ...process.env, CHALK_BASELINE_REF: "HEAD" } });
  };
  return { before, after, check };
}

test("the baseline check passes only when every check passes, and names each failure", () => {
  const { before, after, check } = history();
  const good = { architectures: ["linux/amd64", "linux/arm64"], source_revision: after, component_releases: { api: { source_revision: after } }, protocol_compatibility: { sync: 1 } };
  const passed = check(good);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /baseline check passed/);
  const failures: Array<[Record<string, unknown>, RegExp]> = [
    // An older runtime fails even though the last check, entry enforcement, passes.
    [{ ...good, source_revision: before }, /FAIL the runtime comes from source with the credentials mount/],
    [{ ...good, component_releases: { api: { source_revision: before } } }, /FAIL the API image is built from source/],
    [{ ...good, architectures: ["linux/arm64"] }, /FAIL the manifest lists linux\/amd64/],
    [{ ...good, protocol_compatibility: { sync: 1, entry_writer: 1, entry_migrator: 1, entry_enforcement: true } }, /FAIL the release is not entry-enforced/],
  ];
  for (const [manifest, failure] of failures) {
    const result = check(manifest);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, failure);
    assert.match(result.stdout, /do not fence AWS/);
  }
});

// Runs a script without blocking the event loop, so a listener in this process can accept its connections.
const runAsync = (body: string) =>
  new Promise<{ status: number | null; stdout: string }>((resolve) => {
    const child = spawn("sh", ["-c", body]);
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("close", (status) => resolve({ status, stdout }));
  });

test("the SFU control probe succeeds only when every node's control port answers", async () => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const probe = () => runAsync(script("probe-sfu-control").replaceAll("PROBE_TARGETS", "127.0.0.1").replaceAll("PROBE_PORT", String(port)));
  const open = await probe();
  assert.equal(open.status, 0, open.stdout);
  assert.match(open.stdout, /reachable 127\.0\.0\.1\nall reachable/);
  await new Promise((resolve) => server.close(resolve));
  const closed = await probe();
  assert.equal(closed.status, 1);
  assert.match(closed.stdout, /unreachable 127\.0\.0\.1/);
});
