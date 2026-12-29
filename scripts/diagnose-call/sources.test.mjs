import assert from "node:assert/strict";
import { test } from "node:test";
import { axiom, axiomTable, withFields } from "./axiom.mjs";
import { readSources } from "./sources.mjs";

const MISSING = new Set(["provider_session_id", "journey_id"]);
const refusal = (field) => new Response(JSON.stringify({ code: 400, message: `line: 1, col: 28: invalid field: \"attributes.${field}\"\n\n['private-dataset'] | where ...` }), { status: 400 });

/** An Axiom that refuses any query naming a field in MISSING, and counts every query it is asked. */
function fakeAxiom(rowsFor) {
  const queries = [];
  const fetchImpl = async (_url, init) => {
    const { apl } = JSON.parse(init.body);
    queries.push(apl);
    const refused = [...MISSING].find((field) => apl.includes(`['attributes.${field}']`));
    if (refused) return refusal(refused);
    return Response.json({ matches: rowsFor(apl).map((data, at) => ({ _time: "2026-12-09T00:00:00Z", _rowId: `r${at}`, data })) });
  };
  return { fetchImpl, queries };
}

const dbRow = { event: "db.episode", _time: "2026-12-09T00:00:00Z", ended_at: "2026-12-09T00:30:00Z" };
const readDb = async () => ({ rows: [dbRow], gaps: [] });

test("a refusal names the field it refused and nothing else of the response", async () => {
  const { fetchImpl } = fakeAxiom(() => []);
  await assert.rejects(axiom({ token: "t", dataset: "private-dataset", apl: "where ['attributes.journey_id'] == 'a'", start: 0, end: 1 }, fetchImpl), (error) => error.message === 'Axiom answered HTTP 400: invalid field: "attributes.journey_id"');
});

test("the table format gives the row format's rows, each with an id made from what it says", async () => {
  const rows = [
    { service: { name: "chalk-sfu" }, attributes: { event: "sfu.ice.state", state: "connected", tracks: [{ mid: "0", lost: null }] } },
    { service: { name: "chalk-api" }, body: 'chalk-evidence-v2:{"event":"sdk.telemetry","type":"call_stats","rtt_ms":80}' },
  ];
  const time = "2026-12-09T00:00:00Z";
  const table = {
    fields: ["_sysTime", "_time", "attributes.event", "attributes.state", "attributes.tracks", "body", "service.name"].map((name) => ({ name })),
    columns: [
      [time, time],
      [time, time],
      ["sfu.ice.state", null],
      ["connected", ""],
      [[{ mid: "0", lost: null }], null],
      [null, rows[1].body],
      ["chalk-sfu", "chalk-api"],
    ],
  };
  const query = { token: "t", dataset: "d", apl: "where true", start: 0, end: 1 };
  const legacy = await axiom(query, async () => Response.json({ matches: rows.map((data, at) => ({ _time: time, _rowId: `r${at}`, data })) }));
  const tabular = await axiomTable(query, async () => Response.json({ tables: [table] }));
  const said = (/** @type {Record<string, any>[]} */ list) => list.map(({ _rowId, ...row }) => row);
  assert.deepEqual(said(tabular.rows), said(legacy.rows));
  assert.equal(new Set(tabular.rows.map((row) => row._rowId)).size, 2);
  assert.deepEqual((await axiomTable(query, async () => Response.json({ tables: [table] }))).rows, tabular.rows);
});

test("withFields drops a refused field once and remembers it for the next query", async () => {
  const { fetchImpl, queries } = fakeAxiom(() => []);
  const absent = new Set();
  const told = [];
  const ask = (apl) => axiom({ token: "t", dataset: "d", apl, start: 0, end: 1 }, fetchImpl);
  const build = (present) =>
    `where ${["connection_id", "provider_session_id", "journey_id"]
      .filter((name) => present.has(name))
      .map((name) => `['attributes.${name}'] == 'x'`)
      .join(" or ")}`;
  const fields = ["connection_id", "provider_session_id", "journey_id"];
  await withFields(fields, build, ask, (field) => told.push(field), absent);
  assert.equal(queries.length, 3, "two refusals, then the query that works");
  await withFields(fields, build, ask, (field) => told.push(field), absent);
  assert.equal(queries.length, 4, "the second query starts without the fields already known missing");
  assert.deepEqual(told.sort(), ["journey_id", "provider_session_id"], "each missing field is reported once");
});

test("a missing field is one gap however many chunks of ids ask for it", async () => {
  const connections = Array.from({ length: 250 }, (_, at) => `conn-${at}`);
  const { fetchImpl, queries } = fakeAxiom((apl) => (apl.includes("episode_id") ? connections.map((connection) => ({ connection_id: connection, journey_id: `journey-${connection}`, event: "sfu.session.closed", episode_id: "ep-1" })) : []));
  const { gaps } = await readSources({ episodeId: "ep-1", env: { AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "private-dataset" }, fetchImpl, databaseDays: 14, axiomDays: 30, now: Date.parse("2026-12-09T01:00:00Z"), readDb });
  const absentGaps = gaps.filter((gap) => /has no .* field yet/u.test(gap.what));
  assert.deepEqual(absentGaps.map((gap) => gap.what.match(/no (\w+) field/u)[1]).sort(), ["journey_id", "provider_session_id"]);
  assert.equal(gaps.filter((gap) => gap.blocks).length, 0, JSON.stringify(gaps));
  const refused = queries.filter((apl) => [...MISSING].some((field) => apl.includes(`['attributes.${field}']`)));
  assert.ok(refused.length <= MISSING.size, `each missing field is refused at most once per dataset, got ${refused.length}`);
});

test("a field only the probe finds missing is still reported", async () => {
  const { fetchImpl } = fakeAxiom((apl) => (apl.includes("episode_id") ? [{ event: "sdk.telemetry", episode_id: "ep-1" }] : []));
  const { gaps } = await readSources({ episodeId: "ep-1", env: { AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "private-dataset" }, fetchImpl, databaseDays: 14, axiomDays: 30, now: Date.parse("2026-12-09T01:00:00Z"), readDb });
  assert.deepEqual(
    gaps
      .filter((gap) => /has no .* field yet/u.test(gap.what))
      .map((gap) => gap.what.match(/no (\w+) field/u)[1])
      .sort(),
    ["journey_id", "provider_session_id"],
  );
});
