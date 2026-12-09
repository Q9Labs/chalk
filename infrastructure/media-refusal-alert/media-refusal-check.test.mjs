import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { oncallPayload } from "../oncall-alert.mjs";
import { CAPACITY_REASONS, byNode, evaluate, parseTabular, query, readRefusals, run } from "./media-refusal-check.mjs";

const fullNode = async () => JSON.parse(await readFile(new URL("./testdata/full-node.json", import.meta.url), "utf8"));
const now = new Date("2026-12-08T12:45:00Z");
const window = { startTime: "2026-12-08T12:35:00.000Z", endTime: now.toISOString() };
const env = { CHALK_AXIOM_QUERY_TOKEN: "fake-token", CHALK_AXIOM_LOG_DATASET: "synthetic-private-dataset", ONCALL_WEBHOOK_URL: "https://example.invalid/oncall" };
const ok = (body) => ({ ok: true, json: async () => body });

test("the query reads only SFU capacity refusals and projects no participant or Episode id", () => {
  const apl = query("synthetic-private-dataset");
  assert.match(apl, /\['service.name'\] == 'chalk-sfu' and \['attributes.event'\] == 'sfu.admission.refused'/);
  for (const reason of CAPACITY_REASONS) assert.ok(apl.includes(`'${reason}'`), reason);
  for (const ignored of ["episode_full", "draining", "fences", "holds"]) assert.ok(!apl.includes(`'${ignored}'`), ignored);
  assert.match(apl.split("\n").at(-1), /^\| project node, reason, events, participants, episodes$/);
  assert.match(query("it's"), /^\['it\\'s'\]/);
});

test("pages once per node that turned away two people, merging its reasons", async () => {
  const rows = parseTabular(await fullNode());
  assert.equal(rows.length, 3, "a row without a node incarnation is dropped");
  const [first] = byNode(rows);
  assert.deepEqual(first, { node: "0a1b2c3d", reasons: { node_full: 230, cpu_busy: 4 }, events: 234, participants: 17, episodes: 3 });
  assert.deepEqual(evaluate(rows, window), [
    {
      key: "media-refusal:chalk:0a1b2c3d",
      detail: "Chalk SFU node 0a1b2c3d turned away at least 17 people in 3 calls for lack of room (cpu_busy: 4, node_full: 230). UTC query window: 2026-12-08T12:35:00.000Z to 2026-12-08T12:45:00.000Z.",
    },
  ]);
});

test("one person retrying a refused join does not page", () => {
  assert.deepEqual(evaluate([{ node: "0a1b2c3d", reason: "node_full", events: 12, participants: 1, episodes: 1 }], window), []);
  assert.deepEqual(evaluate([], window), []);
});

test("rejects malformed answers instead of reading them as no refusals", async () => {
  const body = await fullNode();
  for (const broken of [null, {}, { tables: [] }, { ...body, status: { isPartial: true } }]) assert.throws(() => parseTabular(broken), /malformed tabular/);
  for (const [column, value] of [
    [2, -1],
    [3, 1.5],
    [4, "1"],
    [1, null],
  ]) {
    const copy = structuredClone(body);
    copy.tables[0].columns[column][0] = value;
    assert.throws(() => parseTabular(copy), /malformed tabular/);
  }
  const extra = structuredClone(body);
  extra.tables[0].fields.push({ name: "participant", type: "string" });
  extra.tables[0].columns.push(["p", "p", "p", "p"]);
  assert.throws(() => parseTabular(extra), /malformed tabular/);
});

test("a fired alert posts to Oncall and fails the run; a quiet window succeeds without posting", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return url.includes("axiom") ? ok(await fullNode()) : { ok: true, status: 200 };
  };
  assert.equal(await run({ env, fetchImpl, now, log: () => {} }), 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.startTime, window.startTime);
  assert.deepEqual(calls[1].body, oncallPayload(evaluate(parseTabular(await fullNode()), window), { drill: false }));

  const quiet = await fullNode();
  quiet.tables[0].columns = [[], [], [], [], []];
  let posted = false;
  const quietFetch = async (url) => (url.includes("axiom") ? ok(quiet) : ((posted = true), { ok: true, status: 200 }));
  assert.equal(await run({ env, fetchImpl: quietFetch, now, log: () => {} }), 0);
  assert.equal(posted, false);
});

test("drill needs only the webhook, never reads Axiom, and succeeds", async () => {
  const urls = [];
  const fetchImpl = async (url) => (urls.push(url), { ok: true, status: 200 });
  assert.equal(await run({ env: { ONCALL_WEBHOOK_URL: env.ONCALL_WEBHOOK_URL, MEDIA_REFUSAL_CHECK_DRILL: "true" }, fetchImpl, now }), 0);
  assert.deepEqual(urls, [env.ONCALL_WEBHOOK_URL]);
  await assert.rejects(run({ env: { ONCALL_WEBHOOK_URL: env.ONCALL_WEBHOOK_URL }, fetchImpl, now }), /Missing required secrets: CHALK_AXIOM_QUERY_TOKEN, CHALK_AXIOM_LOG_DATASET/);
});

test("Axiom failures fail the run and name neither token nor dataset", async () => {
  const args = { token: "fake-token", dataset: "synthetic-private-dataset", ...window };
  await assert.rejects(readRefusals({ ...args, fetchImpl: async () => ({ ok: false, status: 403 }) }), /^Error: Axiom query answered HTTP 403$/);
  await assert.rejects(readRefusals({ ...args, fetchImpl: async () => ok({}) }), /malformed tabular/);
  await assert.rejects(readRefusals({ ...args, fetchImpl: async () => Promise.reject(new Error("https://api.axiom.co fake-token")) }), /^Error: Axiom query request failed$/);
  const echo = { ok: false, status: 400, text: async () => JSON.stringify({ message: "bad field in synthetic-private-dataset\n| where fake-token" }) };
  await assert.rejects(readRefusals({ ...args, fetchImpl: async () => echo }), /^Error: Axiom query answered HTTP 400: bad field in <dataset>$/);
});
