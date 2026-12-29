// Layer 2: faults in the diagnosis's own inputs. Axiom, Postgres (psql) and the Go ledger command are replaced by fakes that fail
// the ways the real ones do, and each failure must surface as a blocking gap or an exit 69, never as a clean verdict.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { run } from "../diagnose.mjs";
import { realStores } from "../live/stores.mjs";
import { readSources } from "../sources.mjs";
import { judgedAt, runCall, runLive, simStores } from "./engines.mjs";
import { FAULTS } from "./faults.mjs";
import { HEALTHY, healthyCall } from "./timeline.mjs";

const built = FAULTS.find((fault) => fault.name === "media: receiver never took media").build();
const ENV = { AXIOM_TOKEN: "xaat-sim-secret", CHALK_LOG_DATASET: "logs", CHALK_DATABASE_URL: "postgres://reader:secret@127.0.0.1:1/chalk" };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
const legacy = (rows) => json({ status: {}, matches: rows.map((row) => ({ _time: row._time, _rowId: row._rowId, data: { attributes: row.attributes, service: row.service } })) });

/** A fetch that answers every Axiom query with the scenario's rows that name the Episode, then lets `fault` change the answer. */
const axiomOf =
  (fault = (answer) => answer) =>
  async (url, init) => {
    const apl = JSON.parse(init.body).apl;
    const rows = apl.includes(`'${built.episodeId}'`) && !apl.includes("search") ? built.logs.filter((row) => (apl.includes("startswith 'sfu.media.'") && !apl.includes("not (")) === String(row.attributes.event).startsWith("sfu.media.")) : [];
    return fault(legacy(rows), apl);
  };

/** readSources over the fake Axiom, with no database, as `diagnose call` reads. */
const read = (fetchImpl, options = {}) => readSources({ episodeId: built.episodeId, env: { AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "logs" }, fetchImpl, now: judgedAt(built), databaseDays: 365, axiomDays: 30, readDb: async () => ({ rows: [], gaps: [] }), ...options });

describe("layer 2: Axiom failures reach `call` as blocking gaps", () => {
  const cases = {
    "a 5xx": () => json({ message: "unavailable" }, 503),
    "a partial answer": () => json({ status: { isPartial: true }, matches: [] }),
    "an estimate": () => json({ status: { isEstimate: true }, matches: [] }),
    "a refused query": () => json({ message: "bad query" }, 400),
  };
  for (const [name, answer] of Object.entries(cases)) {
    it(`${name} is a blocking gap and the verdict is not clean`, async () => {
      const result = await read(axiomOf(() => answer()));
      assert.ok(
        result.gaps.some((gap) => gap.blocks),
        JSON.stringify(result.gaps),
      );
      assert.notEqual(runCall(built, { rows: () => result.rows, sourceGaps: result.gaps }).outcome, "clean");
    });
  }
  it("a timeout is a blocking gap that names the deadline", async () => {
    const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const result = await read(hang, { deadlineMs: 50 });
    assert.ok(result.gaps.some((gap) => gap.blocks && /deadline passed/u.test(gap.what)));
  });
  it("a field the dataset never saw is dropped and named once, and the read goes on", async () => {
    const refusing = axiomOf((answer, apl) => (apl.includes("journey_id") ? json({ message: 'invalid field: "attributes.journey_id"' }, 400) : answer));
    const result = await read(async (url, init) => {
      const answer = await refusing(url, init);
      return answer.status === 400 ? { ...answer, text: async () => 'invalid field: "attributes.journey_id"' } : answer;
    });
    assert.equal(result.gaps.filter((gap) => /no journey_id field/u.test(gap.what)).length, 1);
  });
  it("an Episode older than Axiom keeps is read from the database alone, and says so", async () => {
    const old = { rows: [{ _rowId: "db:episodes:1", _time: "2026-01-01T00:00:00Z", event: "db.episode", episode_id: built.episodeId, ended_at: "2026-01-01T01:00:00Z" }], gaps: [] };
    const result = await read(axiomOf(), { readDb: async () => old });
    assert.ok(result.gaps.some((gap) => /past the 30 days Axiom keeps/u.test(gap.what)));
  });
  it("a row read twice under one row id counts once", async () => {
    const twice = await read(axiomOf((answer) => ({ ...answer, json: async () => ({ ...(await answer.json()), matches: [...(await answer.json()).matches, ...(await answer.json()).matches] }) })));
    const once = await read(axiomOf());
    assert.equal(twice.rows.length, once.rows.length);
  });
  it("a corrupt evidence body is no evidence and no crash", async () => {
    const corrupt = axiomOf((answer) => ({ ...answer, json: async () => ({ status: {}, matches: (await answer.json()).matches.map((match) => ({ ...match, data: { ...match.data, body: "chalk-evidence-v2:{not json" } })) }) }));
    const result = await read(corrupt);
    assert.ok(result.rows.length > 0);
  });
  it("an Episode with more rows than one spread can hold does not overflow the stack", async () => {
    const many = Array.from({ length: 4999 }, (_, at) => ({ _time: new Date(built.start + at).toISOString(), _rowId: `many-${at}`, attributes: { event: "sdk.telemetry", type: "call_stats", episode_id: built.episodeId, connection_id: `conn-${at}` } }));
    const answer = async () => legacy(many.map((row, at) => ({ ...row, _rowId: `${row._rowId}-${Math.random()}`, attributes: { ...row.attributes, connection_id: `conn-${at}` } })));
    await assert.doesNotReject(read(answer, { deadlineMs: 120_000 }));
  });
});

/** A directory of fake `psql` and `go` commands, first on PATH. */
const bin = mkdtempSync(join(tmpdir(), "diagnose-sim-bin-"));
after(() => rmSync(bin, { recursive: true, force: true }));
const fake = (name, script) => {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
};
const withPath = { ...ENV, PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME };

describe("layer 2: store failures behind --live and sweep exit 69 with a fixed message", () => {
  for (const [code, message] of [
    [2, "connect to the declaration database failed"],
    [3, "the declaration query failed"],
  ]) {
    it(`psql exiting ${code} is "${message}", and the database's own text is never printed`, async () => {
      fake("psql", `echo 'FATAL: password authentication failed for user "reader" at 127.0.0.1' >&2; exit ${code}`);
      const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: realStores(withPath, axiomOf()), now: judgedAt(built) });
      assert.equal(answer.code, 69);
      assert.match(answer.err, new RegExp(message, "u"));
      assert.doesNotMatch(answer.err, /reader|127\.0\.0\.1|password/u);
    });
  }
  it("sweep fails the read when psql fails", async () => {
    fake("psql", "exit 2");
    const answer = await run(["sweep", "--live", "--since", "30m"], { stores: realStores(withPath, axiomOf()), now: judgedAt(built) });
    assert.equal(answer.code, 69);
  });
  it("Axiom answering 5xx twice fails a live read with exit 69, after one retry", async () => {
    let asked = 0;
    const stores = realStores(ENV, async () => {
      asked += 1;
      return json({}, 502);
    });
    const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: { ...simStores([built]), rows: stores.rows }, now: judgedAt(built) });
    assert.equal(answer.code, 69);
    assert.equal(asked, 2);
    assert.match(answer.err, /HTTP 502/u);
  });
  it("Axiom not answering in time fails a live read with exit 69 and says it timed out", async () => {
    const stores = realStores(ENV, async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: { ...simStores([built]), rows: stores.rows }, now: judgedAt(built) });
    assert.equal(answer.code, 69);
    assert.match(answer.err, /no answer within 60 s/u);
  });
  it("a rejected Axiom header never prints the token", async () => {
    const stores = realStores(ENV, async () => {
      throw new TypeError(`Headers.append: "Bearer ${ENV.AXIOM_TOKEN}\n" is an invalid header value.`);
    });
    const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: { ...simStores([built]), rows: stores.rows }, now: judgedAt(built) });
    assert.equal(answer.code, 69);
    assert.match(answer.err, /invalid header value/u);
    assert.doesNotMatch(answer.err, new RegExp(ENV.AXIOM_TOKEN, "u"));
  });
  it("a network failure reaching Axiom fails a live read with exit 69 and names the failure", async () => {
    const stores = realStores(ENV, async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.axiom.co"), { code: "ENOTFOUND" }) });
    });
    const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: { ...simStores([built]), rows: stores.rows }, now: judgedAt(built) });
    assert.equal(answer.code, 69);
    assert.match(answer.err, /ENOTFOUND/u);
  });
  it("Axiom's partial answer fails a live read with exit 69", async () => {
    const stores = realStores(ENV, async () => json({ status: { isPartial: true }, matches: [] }));
    const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: { ...simStores([built]), rows: stores.rows }, now: judgedAt(built) });
    assert.equal(answer.code, 69);
    assert.match(answer.err, /partial/u);
  });
  it("sweep fails when even a 1 ms slice of its window comes back at Axiom's row cap", async () => {
    fake("psql", "exit 0");
    let asked = 0;
    const capped = async () => {
      asked += 1;
      return json({ status: {}, tables: [{ fields: [{ name: "_time" }, { name: "attributes.seq" }], columns: [Array(5000).fill(new Date(built.start).toISOString()), Array.from({ length: 5000 }, (_, at) => asked * 5000 + at)] }] });
    };
    const answer = await run(["sweep", "--live", "--since", "30m"], { stores: realStores(withPath, capped), now: judgedAt(built) });
    assert.equal(answer.code, 69);
    assert.match(answer.err, /more rows than Axiom returns in one answer within 1 ms/u);
  });
});

describe("layer 2: the telemetry ledger's failures leave seats unchecked, never complete", () => {
  for (const [name, script] of [
    ["missing", "echo 'telemetry-watermarks: connect to the ledger failed' >&2; exit 1"],
    ["corrupt", "echo '{not json'"],
    ["naming another tenant", `echo '{"tenant_id":"5e000000-0000-4000-8000-0000000000ff","episode_id":"${built.episodeId}","sources":[]}'`],
  ]) {
    it(`a ${name} ledger reads no client source, so no seat is healthy`, async () => {
      fake("go", script);
      const stores = { ...simStores([built]), ledger: realStores(withPath).ledger };
      const result = await runLive(built, { stores });
      assert.notEqual(result.outcome, "healthy");
      assert.ok(result.gaps.length > 0, "no coverage gap was named");
    });
  }
});

describe("layer 2: rows the rules did not expect", () => {
  it("an unknown event type changes nothing", () => {
    const base = runCall(built);
    const odd = { ...built, logs: [...built.logs, { ...structuredClone(built.logs[0]), _rowId: "odd-1", attributes: { ...built.logs[0].attributes, event: "sdk.telemetry", type: "from_a_future_sdk", seq: 9999 } }] };
    assert.deepEqual(
      runCall(odd).findings.map((finding) => finding.kind),
      base.findings.map((finding) => finding.kind),
    );
  });
  it("stats with no window_ms still measure a long silence", () => {
    const { s } = healthyCall(["host", "guest"], { media: { guest: () => ({ ...HEALTHY, recv_bitrate_kbps: 0 }) } });
    const silent = s.build();
    const unwindowed = { ...silent, logs: silent.logs.map((row) => (row.attributes.type === "call_stats" ? { ...row, attributes: { ...row.attributes, window_ms: undefined } } : row)) };
    assert.ok(runCall(unwindowed).findings.some((finding) => finding.kind === "media_silence"));
  });
});
