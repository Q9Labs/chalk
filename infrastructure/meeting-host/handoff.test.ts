import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const handoff = new URL("./handoff/", import.meta.url).pathname;
const script = (name: string) => (JSON.parse(readFileSync(join(handoff, `${name}.json`), "utf8")) as { commands: string[] }).commands.join("\n");

// A fake host: runuser runs its command as is, and systemctl keeps unit state as files, failing to stop the unit named in STUCK.
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function host(active: string[]) {
  const root = mkdtempSync(join(tmpdir(), "meeting-handoff-"));
  roots.push(root);
  const bin = join(root, "bin");
  const units = join(root, "active");
  mkdirSync(bin);
  mkdirSync(units);
  const stubs: Record<string, string> = {
    runuser: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
    id: "echo 1001",
    systemctl: `d="${units}"; [ "$1" = --user ] && shift
case "$1" in
  stop) [ "$2" = "$STUCK" ] && exit 1; rm -f "$d/$2" ;;
  start) for u in chalk-api.service chalk-sync.service chalk-cloudflared.service chalk-redis.service; do touch "$d/$u"; done ;;
  is-active) [ -e "$d/$3" ] ;;
  disable) echo "disable $2" >> "${root}/log"; [ "$2" = --now ] && rm -f "$d/$3"; true ;;
  enable) echo "enable $2" >> "${root}/log"; [ "$2" = --now ] && touch "$d/$3"; true ;;
  cat) [ "$2" = chalk-sfu-window-controller.service ] ;;
  *) exit 2 ;;
esac`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const unit of active) writeFileSync(join(units, unit), "");
  const run = (name: string, stuck = "") => spawnSync("sh", ["-c", script(name)], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, STUCK: stuck } });
  return {
    run,
    active: () => readdirSync(units).sort(),
    log: () => (existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8") : ""),
  };
}

const serving = ["chalk-api.service", "chalk-cloudflared.service", "chalk-recorder-issuer.service", "chalk-redis.service", "chalk-runtime-watchdog.timer", "chalk-sfu-window-controller.service", "chalk-sync.service"];

test("the fence stops every unit, the connector included, and turns off the boot restore", () => {
  const fake = host(serving);
  const fenced = fake.run("fence");
  assert.equal(fenced.status, 0, fenced.stdout + fenced.stderr);
  assert.match(fenced.stdout, /^fenced$/m);
  assert.deepEqual(fake.active(), []);
  assert.match(fake.log(), /disable chalk-runtime-restore\.service/);
});

test("the fence fails when a unit keeps running", () => {
  const fake = host(serving);
  const fenced = fake.run("fence", "chalk-cloudflared.service");
  assert.equal(fenced.status, 1);
  assert.match(fenced.stdout, /still active: chalk-cloudflared\.service/);
  assert.doesNotMatch(fenced.stdout, /^fenced$/m);
});

test("unfencing restores the boot restore, the SFU window controller and the runtime", () => {
  const fake = host([]);
  const unfenced = fake.run("unfence");
  assert.equal(unfenced.status, 0, unfenced.stdout + unfenced.stderr);
  assert.match(unfenced.stdout, /^unfenced$/m);
  assert.match(fake.log(), /enable chalk-runtime-restore\.service/);
  assert.ok(fake.active().includes("chalk-cloudflared.service"));
  assert.ok(fake.active().includes("chalk-sfu-window-controller.service"));
});

test("the recorder handoff moves all three volumes and is filled in only by the operator", () => {
  for (const name of ["export-recorder-state", "import-recorder-state"]) {
    const body = script(name);
    for (const volume of ["chalk-recorder-issuer", "chalk-recorder-capture", "chalk-recorder-render"]) assert.ok(body.includes(volume), `${name} misses ${volume}`);
    assert.ok(body.includes("s3://HANDOFF_BUCKET/meeting-handoff/HANDOFF_FROM/"));
    assert.equal(spawnSync("sh", ["-n", "-c", body]).status, 0, `${name} does not parse`);
  }
  assert.match(script("import-recorder-state"), /replaced-\$v\.tar/);
});
