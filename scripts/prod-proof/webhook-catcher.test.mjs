import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cleanupByRunId } from "./cleanup.mjs";
import { catcherRequest } from "./webhook-transport.mjs";
import { exposeWebhook, proveWebhookEvents } from "./webhooks.mjs";

// Miniflare runs the Worker and its storage on workerd, the runtime Cloudflare uses.
const { Miniflare } = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"))("miniflare");
const start = (keepSeconds) =>
  new Miniflare({
    modules: true,
    scriptPath: fileURLToPath(new URL("webhook-catcher/worker.mjs", import.meta.url)),
    compatibilityDate: "2026-07-01",
    durableObjects: { CATCHER: { className: "Catcher", useSQLite: true } },
    bindings: { KEEP_SECONDS: keepSeconds },
  });

let worker;
let base;
before(async () => {
  worker = start(3600);
  base = (await worker.ready).href;
});
after(() => worker.dispose());

const send = (token, body, headers = {}) => fetch(new URL(`/${token}`, base), { method: "POST", body, headers });
const newToken = async (limit = 50) => (await catcherRequest(base, "/token", "POST", { default_status: 204, request_limit: limit })).uuid;
const list = async (token) => (await catcherRequest(base, `/token/${token}/requests?sorting=newest&per_page=50`)).data;

test("a webhook comes back byte for byte, with its headers, in the very next list", async () => {
  const token = await newToken();
  for (let round = 0; round < 10; round++) {
    const sent = randomBytes(4096);
    const answer = await send(token, sent, { "webhook-id": `event-${round}`, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.1" });
    assert.equal(answer.status, 204);
    const [newest] = await list(token);
    assert.deepEqual([newest.size, newest.headers["webhook-id"], newest.headers["cf-connecting-ip"]], [4096, [`event-${round}`], undefined]);
    const raw = await catcherRequest(base, `/token/${token}/request/${newest.uuid}/raw`, "GET", undefined, undefined, "arrayBuffer");
    assert.deepEqual(Buffer.from(raw), sent);
  }
});

test("one catcher never shows another's webhooks, and an address nobody created keeps nothing", async () => {
  const [first, second] = [await newToken(), await newToken()];
  await send(first, "{}");
  assert.equal((await list(first)).length, 1);
  assert.equal((await list(second)).length, 0);
  const stranger = randomUUID();
  assert.equal((await send(stranger, "{}")).status, 404);
  await assert.rejects(list(stranger), { status: 404 });
});

test("a catcher refuses a body over 256 KiB and more webhooks than it was made for", async () => {
  const token = await newToken(2);
  assert.equal((await send(token, randomBytes(262_145))).status, 413);
  assert.deepEqual([(await send(token, randomBytes(262_144))).status, (await send(token, "{}")).status, (await send(token, "{}")).status], [204, 204, 429]);
});

test("a deleted catcher is gone, and so is one whose run never cleaned up", async () => {
  const token = await newToken();
  await send(token, "{}");
  await catcherRequest(base, `/token/${token}`, "DELETE", undefined, undefined, "arrayBuffer");
  await assert.rejects(list(token), { status: 404 });
  const short = start(1);
  try {
    const { href } = await short.ready;
    const { uuid } = await catcherRequest(href, "/token", "POST", {});
    await delay(2500);
    await assert.rejects(catcherRequest(href, `/token/${uuid}/requests`), { status: 404 });
  } finally {
    await short.dispose();
  }
});

test("the proof receives a signed webhook through the catcher and cleanup removes it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "catcher-proof-"));
  const secret = randomBytes(32);
  const endpoint = { revision: 1, secret: `whsec_${secret.toString("base64")}` };
  const calls = [];
  const ownerRequest = async (method, path, body) => {
    calls.push(body);
    return { ...endpoint, enabled: body.enabled };
  };
  const tenantId = randomUUID();
  const config = { tenant_id: tenantId, webhook_service_url: base, webhook_endpoint_id: "endpoint-1" };
  const run = { config, directory, ownership: {}, resources: [], ownerRequest, tenantPath: `/v1/tenants/${tenantId}`, signal: AbortSignal.timeout(60_000) };
  t.after(async () => {
    for (const resource of run.resources) await resource.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const receiver = { events: new Map() };
  await exposeWebhook(run, receiver);
  const url = calls.find((body) => body.url).url;
  const fixture = JSON.parse(await readFile(new URL("../../contract/webhooks/v1/fixtures.json", import.meta.url), "utf8"));
  const started = JSON.parse(fixture.fixtures.find((entry) => entry.event === "episode.started").body_utf8);
  const body = JSON.stringify({ ...started, tenant_id: tenantId });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${started.id}.${timestamp}.${body}`).digest("base64");
  assert.equal((await fetch(url, { method: "POST", body, headers: { "webhook-id": started.id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${signature}` } })).status, 204);
  await proveWebhookEvents(receiver, [{ event: "episode.started", objectId: started.data.object.id }], run.signal);

  // The endpoint calls of cleanup go to the API, which here only has to accept them.
  const api = createServer((request, response) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...endpoint, enabled: false, spaces: [], transcripts: [], page: {} })));
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => api.close());
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  const cleanCatcher = async () => {
    const results = await cleanupByRunId({ ...config, api_key: "chalk_sk_test", api_url: apiUrl, web_url: apiUrl }, "run-1", directory, run.ownership);
    return results.find((entry) => entry.kind === "webhook-catcher")?.result;
  };
  assert.equal(await cleanCatcher(), "passed");
  await assert.rejects(list(run.ownership.webhook.catcherId), { status: 404 });
  // A second cleanup, or a delete whose answer was lost and is tried again, finds the catcher already gone.
  assert.equal(await cleanCatcher(), "passed");
});

test("one failed answer does not end the run: creating and deleting a catcher are tried again", async () => {
  const seen = [];
  const flaky = createServer((request, response) => {
    seen.push(request.method);
    const first = seen.filter((method) => method === request.method).length === 1;
    response.writeHead(first ? 503 : 200, { "Content-Type": "application/json" }).end('{"uuid":"made"}');
  });
  await new Promise((resolve) => flaky.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${flaky.address().port}`;
    assert.equal((await catcherRequest(url, "/token", "POST", {})).uuid, "made");
    await catcherRequest(url, "/token/made", "DELETE", undefined, undefined, "arrayBuffer");
    assert.deepEqual(seen, ["POST", "POST", "DELETE", "DELETE"]);
  } finally {
    flaky.close();
  }
});
