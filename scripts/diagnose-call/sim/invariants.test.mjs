// Layer 0: properties every engine keeps whatever the call was. The first three read the diagnosis's own source and the producers'
// sources; the rest run the fault library through metamorphic transforms that change how rows arrive and never what happened.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { run } from "../diagnose.mjs";
import { main } from "../index.mjs";
import { KINDS } from "../kinds.mjs";
import { readSources } from "../sources.mjs";
import { runCall, runLive, runSweep, judgedAt } from "./engines.mjs";
import { FAULTS } from "./faults.mjs";
import { consumed, consumedNames, declaredFields, emittedEvents, producedKinds, producerLiterals, readFields } from "./static.mjs";
import { scenario, settle } from "./timeline.mjs";
import { duplicated, foreignEpisode, sharingIds, shifted, shuffled, without } from "./transforms.mjs";

const UNREAD = JSON.parse(readFileSync(new URL("./unread-events.json", import.meta.url), "utf8"));

/** Fields rules read that no producer names, each with why the read stays. */
const UNNAMED_FIELDS = {
  available_incoming_kbps: "the browser's downlink estimate: no SDK build logs it, so rules read its absence as an unmeasured downlink and say so",
  legacy_route: "a field SDKs before client telemetry set on replayed reports; the rules still skip those replays",
};

describe("layer 0: the engine's own source", () => {
  it("every kind a rule can produce, including the session outcome map, is in KINDS", () => {
    const missing = [...producedKinds()].filter(([kind]) => !KINDS.includes(kind));
    assert.deepEqual(missing, [], `kinds produced but not ranked in KINDS: ${JSON.stringify(missing)}`);
  });

  it("every kind the client-signal, Recording and audio rules name is ranked in KINDS", () => {
    const files = ["../signals.mjs", "../recordings.mjs", "../audio.mjs", "../silence.mjs", "../missed.mjs", "../live/arrival.mjs", "../live/seat-story.mjs"];
    const text = files.map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    const codes = [...text.matchAll(/(?:finding|make)\((?:"(?:broken|degraded|note)", )?"([a-z_]+)"/gu)].map((match) => match[1]);
    assert.ok(codes.length >= 10, `found only ${codes.length} kinds; the pattern no longer matches how the rules name them`);
    assert.deepEqual(
      codes.filter((code) => !KINDS.includes(code)),
      [],
    );
  });

  it("every field a rule reads is declared by a producer contract or named by a producer", () => {
    const declared = declaredFields();
    const literals = producerLiterals();
    const unknown = [...readFields()].filter(([field]) => !declared.has(field) && !literals.has(field) && !(field in UNNAMED_FIELDS));
    assert.deepEqual(unknown, [], `fields read that no producer writes: ${JSON.stringify(unknown)}`);
    const stale = Object.keys(UNNAMED_FIELDS).filter((field) => declared.has(field) || literals.has(field) || !readFields().has(field));
    assert.deepEqual(stale, [], "an unnamed-field entry is now produced or no longer read: remove it");
  });

  it("every emitted event is read by an engine or listed as unread, and the unread list only shrinks", () => {
    const names = consumedNames();
    const unread = [...emittedEvents().keys()].filter((event) => !consumed(names, event));
    const outOfScope = (event) => Object.keys(UNREAD.out_of_scope).some((prefix) => event.startsWith(prefix));
    const unlisted = unread.filter((event) => !outOfScope(event) && !(event in UNREAD.blind_spots));
    assert.deepEqual(unlisted, [], `events emitted that no engine reads and no list names: add a reader, or list them in sim/unread-events.json with why`);
    const stale = Object.keys(UNREAD.blind_spots).filter((event) => !unread.includes(event));
    assert.deepEqual(stale, [], "a blind spot is now read, or no longer emitted: remove it from sim/unread-events.json");
    const unusedPrefixes = Object.keys(UNREAD.out_of_scope).filter((prefix) => !unread.some((event) => event.startsWith(prefix)));
    assert.deepEqual(unusedPrefixes, [], "an out-of-scope prefix matches no unread event: remove it");
  });
});

/** An engine's verdict as a comparable value: the outcome and each finding's kind, level and person. */
const verdictOf = (result) => ({ outcome: result.outcome, findings: [...new Set(result.findings.map((finding) => `${finding.kind}|${finding.level}|${finding.who}`))].sort() });

describe("layer 0: metamorphic invariants over the fault library", () => {
  for (const fault of FAULTS) {
    const built = fault.build();
    it(`${fault.name}: shuffled, duplicated or replayed rows give the same verdict`, async () => {
      for (const engine of [runCall, runSweep]) {
        const base = verdictOf(await engine(built));
        assert.deepEqual(verdictOf(await engine(shuffled(built))), base, `${engine.name} changed its verdict when the rows came in another order`);
        assert.deepEqual(verdictOf(await engine(duplicated(built))), base, `${engine.name} changed its verdict when rows were read twice or replayed`);
      }
      assert.deepEqual(verdictOf(await runLive(shuffled(built))), verdictOf(await runLive(built)), "live changed its verdict when the rows came in another order");
    });

    it(`${fault.name}: shifting every time leaves the findings`, async () => {
      const delta = 3 * 86_400_000 + 17 * 60_000 + 431;
      const moved = shifted(built, delta);
      for (const engine of [runCall, runSweep]) assert.deepEqual(verdictOf(await engine(moved)), verdictOf(await engine(built)), `${engine.name} changed its verdict when every time moved`);
      assert.deepEqual(verdictOf(await runLive(moved, { now: judgedAt(built) + delta })), verdictOf(await runLive(built)), "live changed its verdict when every time moved");
    });

    it(`${fault.name}: another Episode's rows never change this one's verdict`, async () => {
      const own = sharingIds(built);
      const other = foreignEpisode();
      for (const engine of [runCall, runSweep, runLive]) assert.deepEqual(verdictOf(await engine(own, { others: [other] })), verdictOf(await engine(own)), `${engine.name} took rows of another Episode that shares a journey or trace id`);
    });

    for (const engine of [runCall, runSweep]) {
      it(`${fault.name}: dropping a source never turns a bad call clean in ${engine.name} without naming a gap`, async () => {
        const base = await engine(built);
        if (base.outcome !== "broken" && base.outcome !== "degraded") return;
        const cleared = [];
        for (const source of ["client", "api", "sfu", "sync"]) {
          const thinned = await engine(without(built, source));
          if (["clean", "healthy"].includes(thinned.outcome) && !thinned.gaps.some((gap) => gap.blocks !== false)) cleared.push(source);
        }
        assert.deepEqual(cleared, [], `${engine.name} called a ${base.outcome} call clean without these sources and named no gap`);
      });
    }
  }
  it("the sweep counts a replayed upload once", async () => {
    const fault = FAULTS.find((one) => one.name.startsWith("browser: Sync closes 1008"));
    const built = fault.build();
    const once = await runSweep(built);
    const twice = await runSweep(duplicated(built));
    assert.equal(twice.findings.find((finding) => finding.kind === "sync_socket_closed")?.raw.detail, once.findings.find((finding) => finding.kind === "sync_socket_closed")?.raw.detail);
  });
});

/** An Axiom answer of `count` rows that name the Episode, as the legacy format returns them. */
const axiomAnswer = (count, episode) => ({
  ok: true,
  status: 200,
  json: async () => ({ status: {}, matches: Array.from({ length: count }, (_, at) => ({ _time: new Date(Date.UTC(2026, 11, 1, 10) + at).toISOString(), _rowId: `cap-${at}`, data: { attributes: { event: "sdk.telemetry", type: "call_stats", episode_id: episode } } })) }),
});

describe("layer 0: truncation is a blocking gap, never a silent cut", () => {
  const fault = FAULTS[0];
  const built = fault.build();
  it("call: a capped answer is a blocking gap", async () => {
    const read = await readSources({ episodeId: built.episodeId, env: { AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "logs" }, fetchImpl: async () => axiomAnswer(5000, built.episodeId), now: judgedAt(built), databaseDays: 365, axiomDays: 30, readDb: async () => ({ rows: [], gaps: [] }) });
    assert.ok(
      read.gaps.some((gap) => gap.blocks && /row cap/u.test(gap.what)),
      JSON.stringify(read.gaps),
    );
    const result = runCall(built, { sourceGaps: read.gaps });
    assert.notEqual(result.outcome, "clean");
  });
  it("live: an answer still capped in one millisecond fails the read (exit 69)", async () => {
    const { realStores } = await import("../live/stores.mjs");
    const stores = { ...realStores({ AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "logs", CHALK_DATABASE_URL: "postgres://x@127.0.0.1:1/x" }, async () => axiomAnswer(5000, built.episodeId)) };
    const sim = (await import("./engines.mjs")).simStores([built]);
    const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId], { stores: { ...sim, rows: stores.rows }, now: judgedAt(built) });
    assert.equal(answer.code, 69, answer.err);
    assert.match(answer.err, /more rows than Axiom returns in one answer/u);
  });
});

describe("layer 0: a read that stops early proves nothing about the rest of the call", () => {
  // No one had anything on when the read stopped, and then someone talked for minutes that the Recording lost.
  const s = scenario();
  const [host, guest] = [s.seat("host", { role: "host" }), s.seat("guest", { at: 1 })];
  for (const seat of [host, guest]) settle(s, seat, () => ({}), { publishes: false });
  s.sfu(300, "sfu.publication.started", host, { source: "microphone", media_kind: "audio" });
  s.recording({ status: "failed", pipeline_state: "terminal_failure", failure_code: "capture_empty", jobs: [{ kind: "capture", state: "terminal_failure", error_code: "capture_empty", attempt_count: 1 }] });
  const built = s.build();
  for (const [name, to] of [
    ["the whole call", judgedAt(built)],
    ["the call's quiet first minutes", built.start + 200_000],
  ])
    it(`sweep: an empty capture is a failed Recording when it read ${name}`, async () => {
      const result = await runSweep(built, { to });
      assert.deepEqual(
        result.findings.filter((finding) => ["recording_failed", "nobody_published"].includes(finding.kind)).map((finding) => [finding.kind, finding.level]),
        [["recording_failed", "broken"]],
      );
    });
});

describe("layer 0: the command-line contract", () => {
  const EPISODE = "5e000001-0000-4000-8000-000000000001";
  const TENANT = "5e000000-0000-4000-8000-00000000000a";
  const silenced = async (work) => {
    const error = console.error;
    const log = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      return await work();
    } finally {
      console.error = error;
      console.log = log;
    }
  };
  it("call with no Episode id exits 64", async () => assert.equal(await silenced(() => main([], {})), 64));
  it("call with a flag it does not take exits 64 before it reads anything", async () => {
    assert.equal(await silenced(() => main([EPISODE, "--json"], {}).catch(() => "threw")), 64);
  });
  it("call with an argument in the wrong place exits 64 instead of diagnosing the tenant id", async () => {
    assert.equal(await silenced(() => main(["--tenant", TENANT, EPISODE], {}).catch(() => "threw")), 64);
  });
  it("call with two Episode ids exits 64", async () => {
    assert.equal(await silenced(() => main([EPISODE, TENANT], {}).catch(() => "threw")), 64);
  });
  it("sweep with a flag it does not take exits 64", async () => {
    const answer = await run(["sweep", "--live", "--episode", EPISODE], { stores: /** @type {any} */ ({}) });
    assert.equal(answer.code, 64);
  });
  it("--live without a tenant exits 64", async () => {
    const answer = await run(["--live", "--episode", EPISODE], { stores: /** @type {any} */ ({}) });
    assert.equal(answer.code, 64);
  });
});
