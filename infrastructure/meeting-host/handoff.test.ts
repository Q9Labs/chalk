import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bounded, handoff, script, temporary, hostTest } from "./handoff-fixtures.ts";

const runtime = "chalk-api.service chalk-sync.service chalk-cloudflared.service chalk-redis.service";

// A fake host: runuser runs its command as is, and systemctl keeps each unit's state in a file, refusing to stop the
// unit named in STUCK. Units in `installed` exist as root units; the runtime files under /run exist unless `runFiles` is false.
function host(units: Record<string, string>, options: { installed?: string[]; runFiles?: boolean } = {}) {
  const root = temporary("meeting-handoff-");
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
    `  start) echo "start $2" >> "$log"; [ "$2" = "$STUCK" ] && exit 1; for u in ${runtime}; do echo active > "$d/$u"; done ;;`,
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
    run: (name: string, stuck = "") => spawnSync("sh", ["-c", script(name)], { ...bounded, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, STUCK: stuck, CHALK_RUN_ROOT: run } }),
    active: () => readdirSync(state).sort(),
    log: () => (existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8") : ""),
  };
}

const serving = Object.fromEntries(["chalk-api.service", "chalk-cloudflared.service", "chalk-host-lease.service", "chalk-recorder-issuer.service", "chalk-redis.service", "chalk-runtime-watchdog.timer", "chalk-sfu-window-controller.service", "chalk-sync.service"].map((unit) => [unit, "active"]));

hostTest("the fence stops every unit, the connector included, and an in-flight boot restore", () => {
  const fake = host({ ...serving, "chalk-runtime-restore.service": "activating" });
  const fenced = fake.run("fence");
  assert.equal(fenced.status, 0, fenced.stdout + fenced.stderr);
  assert.match(fenced.stdout, /^fenced$/m);
  assert.deepEqual(fake.active(), []);
  assert.match(fake.log(), /disable --now chalk-runtime-restore\.service/);
});

hostTest("the fence fails while a unit is still running or still starting", () => {
  for (const value of ["active", "activating"]) {
    const fake = host({ ...serving, "chalk-cloudflared.service": value });
    const fenced = fake.run("fence", "chalk-cloudflared.service");
    assert.equal(fenced.status, 1);
    assert.match(fenced.stdout, /still running: chalk-cloudflared\.service/);
    assert.doesNotMatch(fenced.stdout, /^fenced$/m);
  }
});

hostTest("the fence works on a droplet whose first deploy failed before it installed the boot restore", () => {
  const fake = host({ "chalk-api.service": "active", "chalk-cloudflared.service": "active" }, { installed: [] });
  const fenced = fake.run("fence");
  assert.equal(fenced.status, 0, fenced.stdout + fenced.stderr);
  assert.deepEqual(fake.active(), []);
});

hostTest("unfencing starts the installed runtime and turns the boot restore back on", () => {
  const fake = host({});
  const unfenced = fake.run("unfence");
  assert.equal(unfenced.status, 0, unfenced.stdout + unfenced.stderr);
  assert.match(unfenced.stdout, /^unfenced$/m);
  assert.match(fake.log(), /enable chalk-runtime-restore\.service/);
  assert.match(fake.log(), /start chalk-runtime\.target/);
  assert.ok(fake.active().includes("chalk-cloudflared.service"));
  assert.ok(fake.active().includes("chalk-sfu-window-controller.service"));
});

// The runtime does not start while another host holds the lease. A host refused that way must stay fenced: with its boot
// restore on, a later reboot would start it the moment the other host stops for a deploy.
hostTest("unfencing a host whose runtime does not start leaves its boot restore and window controller off", () => {
  for (const [stuck, runFiles] of [
    ["chalk-runtime.target", true],
    ["chalk-runtime-restore.service", false],
  ] as const) {
    const fake = host({}, { runFiles });
    const unfenced = fake.run("unfence", stuck);
    assert.notEqual(unfenced.status, 0);
    assert.doesNotMatch(unfenced.stdout, /^unfenced$/m);
    assert.doesNotMatch(fake.log(), /enable/);
    assert.deepEqual(fake.active(), []);
  }
});

hostTest("unfencing after a reboot runs the boot restore, because the runtime files under /run are gone", () => {
  const fake = host({}, { runFiles: false });
  const unfenced = fake.run("unfence");
  assert.equal(unfenced.status, 0, unfenced.stdout + unfenced.stderr);
  assert.match(fake.log(), /start chalk-runtime-restore\.service/);
  assert.doesNotMatch(fake.log(), /start chalk-runtime\.target/);
});

hostTest("pausing the window controller stops it and keeps it off, and fails unless it is really down", () => {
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

hostTest("resuming the window controller turns it back on and fails unless it runs", () => {
  const fake = host({});
  const resumed = fake.run("resume-sfu-window");
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.match(fake.log(), /enable --now chalk-sfu-window-controller\.service/);
  assert.ok(fake.active().includes("chalk-sfu-window-controller.service"));
});

// A repository where the credentials-file provider arrives in the middle commit.
function history() {
  const root = temporary("meeting-baseline-");
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { ...bounded, cwd: root, encoding: "utf8" }).stdout.trim();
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
    return spawnSync(join(handoff, "check-baseline"), ["manifest.json"], { ...bounded, cwd: root, encoding: "utf8", env: { ...process.env, CHALK_BASELINE_REF: "HEAD" } });
  };
  return { before, after, check };
}

hostTest("the baseline check passes only when every check passes, and names each failure", () => {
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
    const child = spawn("sh", ["-c", body], bounded);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("close", (status) => resolve({ status, stdout }));
  });

hostTest("the SFU control probe succeeds only when every node's control port answers", async () => {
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
