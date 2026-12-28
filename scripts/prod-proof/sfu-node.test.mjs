import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openEpisode } from "./proofs.mjs";
import { createRun, loadConfig, request } from "./runtime.mjs";
import { checkEpisodesStayedOnSfuNode } from "./sfu-node.mjs";
import { startTrackedEpisode } from "./tracked-episode.mjs";

const space = { id: "s", media_plane: "chalk_sfu", recording_policy: "manual", transcription_policy: "on_demand" };
const proofEnvironment = {
  CHALK_PROOF_CONFIG_SOURCE: "env",
  CHALK_PROOF_API_KEY: "chalk_sk_test",
  CHALK_PROOF_TENANT_ID: "t",
  CHALK_PROOF_WEB_URL: "https://web.example.test",
  CHALK_PROOF_PROOF_ORIGIN: "https://web.example.test",
  CHALK_PROOF_WEBHOOK_SERVICE_URL: "https://hooks.example.test",
  CHALK_PROOF_WEBHOOK_ENDPOINT_ID: "w",
};

// An API whose empty home node is sgp1-a. It places an Episode on the node the operator names, unless it predates the option.
async function api(context, { knowsTheOption = true } = {}) {
  const seen = [];
  const nodes = [];
  const server = createServer((incoming, response) => {
    seen.push({ method: incoming.method, url: incoming.url, node: incoming.headers["x-chalk-operator-node"], token: incoming.headers["x-chalk-operator-token"], tenant: incoming.headers.authorization });
    if (incoming.method === "POST") nodes.push((knowsTheOption && incoming.headers["x-chalk-operator-node"]) || "sgp1-a");
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(incoming.url.endsWith("/spaces") ? space : { id: "e", config_snapshot: { media_plane_binding: { node: nodes.at(-1) } } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen, move: (node) => nodes.push(node) };
}

async function withEnvironment(values, action) {
  const before = { ...process.env };
  Object.assign(process.env, values);
  try {
    return await action();
  } finally {
    for (const name of Object.keys(values)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
}

async function proofRun(server, environment) {
  const config = await withEnvironment({ ...proofEnvironment, CHALK_PROOF_API_URL: server.url, ...environment }, () => loadConfig({ readiness: false }));
  const run = await createRun(config, await mkdtemp(`${tmpdir()}/proof-sfu-node-`));
  run.apiRequest = (method, path, body) => request(config, method, path, body, run.owner);
  return run;
}

const frankfurt = { CHALK_PROOF_SFU_NODE: "fra1-a", CHALK_OPERATOR_READ_TOKEN: "operator" };

test("a proof that names a node starts its Episode there, with the operator token beside its own key", async (context) => {
  const server = await api(context);
  const run = await proofRun(server, frankfurt);
  await startTrackedEpisode(run, space);
  assert.deepEqual(await checkEpisodesStayedOnSfuNode(run), { node: "fra1-a", episodes: 1 });
  const [create, read] = server.seen;
  assert.deepEqual([create.node, create.token, create.tenant], ["fra1-a", "operator", "Bearer chalk_sk_test"]);
  assert.deepEqual([read.method, read.node, read.token], ["GET", undefined, undefined], "only the request that places an Episode carries the token");
});

test("an API that ignores the name fails the proof, and the Episode it started is still recorded for cleanup", async (context) => {
  const run = await proofRun(await api(context, { knowsTheOption: false }), frankfurt);
  await assert.rejects(startTrackedEpisode(run, space), /runs on sgp1-a, not on fra1-a/);
  assert.deepEqual(JSON.parse(await readFile(`${run.directory}/ownership.json`)).episodes, [{ space_id: "s", id: "e" }]);
});

test("a call that left the node while the proof ran fails it", async (context) => {
  const server = await api(context);
  const run = await proofRun(server, frankfurt);
  await startTrackedEpisode(run, space);
  server.move("sgp1-a");
  await assert.rejects(checkEpisodesStayedOnSfuNode(run), /runs on sgp1-a, not on fra1-a/);
});

test("a proof that needs no media is checked on the node too", async (context) => {
  const run = await proofRun(await api(context), frankfurt);
  await openEpisode(run);
  assert.deepEqual(await checkEpisodesStayedOnSfuNode(run), { node: "fra1-a", episodes: 1 });
});

test("the operator token goes only over https and never follows a redirect", async (context) => {
  const other = await api(context);
  const redirecting = createServer((_, response) => response.writeHead(307, { Location: other.url }).end());
  await new Promise((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
  context.after(() => redirecting.close());
  const run = await proofRun({ url: `http://127.0.0.1:${redirecting.address().port}` }, frankfurt);
  await assert.rejects(startTrackedEpisode(run, space), /fetch failed/);
  assert.deepEqual(other.seen, []);
  await assert.rejects(proofRun({ url: "http://api.example.test" }, frankfurt), /only over https/);
});

test("an empty --sfu-node is refused, so an unset shell variable cannot leave the node to placement", () => {
  const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("index.mjs", import.meta.url)), "smoke", "--sfu-node="], { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, CHALK_PROOF_SFU_NODE: "fra1-a" } });
  assert.notEqual(status, 0);
  assert.match(stderr, /Usage: pnpm prod:proof/);
});

test("a proof that started no Episode proved nothing about the node", async (context) => {
  await assert.rejects(checkEpisodesStayedOnSfuNode(await proofRun(await api(context), frankfurt)), /No Episode of this run/);
});

test("a proof that names no node sends no operator header and takes any node", async (context) => {
  const server = await api(context);
  const run = await proofRun(server, { CHALK_OPERATOR_READ_TOKEN: "operator" });
  await startTrackedEpisode(run, space);
  assert.equal(await checkEpisodesStayedOnSfuNode(run), undefined);
  assert.deepEqual([server.seen[0].node, server.seen[0].token], [undefined, undefined]);
});

test("naming a node needs a real name and the operator token", async (context) => {
  const server = await api(context);
  await assert.rejects(proofRun(server, { CHALK_PROOF_SFU_NODE: "fra1-a", CHALK_OPERATOR_READ_TOKEN: "" }), /needs the operator token/);
  await assert.rejects(proofRun(server, { ...frankfurt, CHALK_PROOF_SFU_NODE: "fra1 a" }), /must be a node name/);
});
