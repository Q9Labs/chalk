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

test("only the recorder's media peer packages in the API import pion, and nothing in the API imports the SFU data plane", () => {
  const peer = { "apps/api/internal/recorderworker/peer.go": 'package recorderworker\n\nimport "github.com/pion/webrtc/v4"\n', "apps/api/internal/recordingdecode/d.go": 'import (\n\t"github.com/pion/rtp"\n)\n', "apps/api/internal/adapters/pion/p.go": 'import "github.com/pion/rtcp"\n' };
  assert.deepEqual(errorsFor(peer), []);
  const control = errorsFor({ ...peer, "apps/api/internal/rooms/media.go": 'import (\n\t"context"\n\trtp "github.com/pion/rtp"\n)\n' });
  assert.equal(control.length, 1);
  assert.match(control[0], /apps\/api\/internal\/rooms\/media\.go: api-no-rtp-packet-plane: .*github\.com\/pion\/rtp/u);
  const dataPlane = errorsFor({ ...peer, "apps/api/internal/recorderworker/tap.go": 'import "github.com/q9labs/chalk/features/media/sfu/internal/forward"\n' });
  assert.equal(dataPlane.length, 1);
  assert.match(dataPlane[0], /SFU data plane/u);
  const stale = errorsFor({ "apps/api/internal/recorderworker/peer.go": "package recorderworker\n", "apps/api/internal/recordingdecode/d.go": 'import "github.com/pion/rtp"\n', "apps/api/internal/adapters/pion/p.go": 'import "github.com/pion/rtcp"\n' });
  assert.equal(stale.length, 1);
  assert.match(stale[0], /recorderworker\/: api-no-rtp-packet-plane: no longer imports pion/u);
});

test("the SFU never depends on Postgres or SQL", () => {
  assert.deepEqual(errorsFor({ "features/media/sfu/internal/a/a.go": 'import (\n\t"net/http"\n\t"github.com/q9labs/chalk/features/media/sfu/protocol"\n)\n', "features/media/sfu/go.mod": "module x\n\nrequire github.com/pion/webrtc/v4 v4.2.18\n" }), []);
  for (const [file, text] of [
    ["features/media/sfu/internal/a/a.go", 'import "database/sql"\n'],
    ["features/media/sfu/cmd/sfu/main.go", 'import (\n\tpg "github.com/jackc/pgx/v5/pgxpool"\n)\n'],
    ["features/media/sfu/internal/b/b.go", 'import _ "github.com/lib/pq"\n'],
    ["features/media/sfu/go.mod", "module x\n\nrequire (\n\tgithub.com/jackc/pgx/v5 v5.7.1\n)\n"],
  ]) {
    const errors = errorsFor({ [file]: text });
    assert.equal(errors.length, 1, file);
    assert.match(errors[0], /sfu-no-database/u);
  }
});

test("Sync never names SFU fleet topology or calls an SFU control path, but serves its own /readyz", () => {
  assert.deepEqual(errorsFor({ "apps/sync/lib/chalk_sync/transport/router.ex": 'get("/readyz") do\n', "apps/sync/lib/chalk_sync/obs/registry.ex": '"sfu.media.ingress" => %{}\n', "apps/sync/config/runtime.exs": 'System.get_env("CHALK_SYNC_PROVIDER_BRIDGE_URL")\n' }), []);
  for (const [file, text] of [
    ["apps/sync/config/runtime.exs", 'System.fetch_env!("CHALK_SFU_NODES")\n'],
    ["apps/sync/lib/chalk_sync/media.ex", 'System.get_env("SFU_CONTROL_URL")\n'],
    ["apps/sync/lib/chalk_sync/media.ex", 'url = base <> "/v1/episodes/end"\n'],
    ["apps/sync/lib/chalk_sync/media.ex", ':httpc.request(:post, {node <> "/v1/sessions", [], ~c"application/json", body}, [], [])\n'],
  ]) {
    const errors = errorsFor({ [file]: text });
    assert.equal(errors.length, 1, text);
    assert.match(errors[0], /sync-no-direct-sfu/u);
  }
});

test("clients never read SFU topology or pick an SFU node", () => {
  assert.deepEqual(errorsFor({ "sdks/typescript/client/src/media/sfu-limits.ts": "// The SFU waits (SFU_NEGOTIATION_TIMEOUT).\nconst endpoint = grant.sfu.url;\n", "apps/web/src/x.test.ts": 'const nodes = "CHALK_SFU_NODES";\n' }), []);
  for (const [file, text] of [
    ["apps/web/src/lib/media.ts", "const nodes = import.meta.env.VITE_CHALK_SFU_NODES;\n"],
    ["apps/mobile/src/call.ts", 'const host = process.env.EXPO_PUBLIC_SFU_HOST ?? "";\n'],
    ["sdks/typescript/client/src/media/route.ts", "export function selectSfuNode(nodes: string[]) { return nodes[0]; }\n"],
  ]) {
    const errors = errorsFor({ [file]: text });
    assert.equal(errors.length, 1, text);
    assert.match(errors[0], /client-no-sfu-node-selection/u);
  }
});

const autoUnmuteBaseline = { "sdks/typescript/react/src/components/device-access/store.ts": "pending.stop = watch(() => void this.retry(device));\n" };

test("a permission, device-change or recovery callback never turns a device on", () => {
  const clear = 'status.addEventListener("change", () => setRefusal(undefined));\nconst stop = watchRecovery(ports, "camera", reason, observed, () => markReady("camera"));\nbutton.onclick = () => client.media.setMicrophoneEnabled(true);\n';
  assert.deepEqual(errorsFor({ ...autoUnmuteBaseline, "apps/web/src/call/devices.ts": clear }), []);
  for (const text of [
    'status.addEventListener("change", () => {\n  if (status.state === "granted") void client.media.setMicrophoneEnabled(true);\n});\n',
    'navigator.mediaDevices.addEventListener("devicechange", changed);\nfunction changed() {\n  void media.setCameraEnabled( true);\n}\n',
    "const stop = watchRecovery(ports, device, reason, observed, () => enableCamera());\n",
    "issue.watch(() => void store.retry(device));\n",
  ]) {
    const errors = errorsFor({ ...autoUnmuteBaseline, "sdks/typescript/react/src/pre-join/devices.ts": text });
    assert.equal(errors.length, 1, text);
    assert.match(errors[0], /pre-join\/devices\.ts: client-no-permission-auto-unmute/u);
  }
});

test("the auto-unmute baseline only shrinks", () => {
  const errors = errorsFor({ "sdks/typescript/react/src/components/device-access/store.ts": "pending.stop = watch(() => this.markReady(device));\n" });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /remove it from permissionAutoUnmuteBaseline/u);
});
