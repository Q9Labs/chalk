// Layer 1: every fault of the library through every engine, against the one expectation the library states for it. An engine that
// must catch a fault names it with the same kind, level and person as the others; an engine that cannot must not call the Episode
// clean or healthy; no engine may report a kind the fault rules out. An assertion a known flaw breaks is a todo that names the flaw.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCall, runLive, runSweep } from "./engines.mjs";
import { FAULTS, proberAndCustomer } from "./faults.mjs";

const ENGINES = { call: runCall, live: runLive, sweep: runSweep };
/** The outcome an engine must reach when the worst expected finding has this level. */
const OUTCOMES = { broken: ["broken"], degraded: ["degraded", "broken"], note: ["clean", "healthy", "unknown"] };
const SILENT = new Set(["clean", "healthy"]);

const summary = (result) => JSON.stringify({ outcome: result.outcome, findings: result.findings.map(({ kind, level, who }) => [kind, level, who]), ...(result.err ? { err: result.err } : {}) });

/** The finding of `result` that matches one expected finding, or undefined. */
function matching(result, expected) {
  return result.findings.find(
    (found) =>
      found.kind === expected.kind &&
      found.level === expected.level &&
      (expected.who === undefined || expected.who === null || found.who === expected.who) &&
      (expected.side === undefined || found.side === undefined || found.side === expected.side) &&
      (expected.stage === undefined || found.stage === undefined || found.stage === expected.stage),
  );
}

/** The worst level a fault expects, or null when it expects no finding. */
const worst = (expect) => ["broken", "degraded", "note"].find((level) => expect.some((one) => one.level === level)) ?? null;

for (const fault of FAULTS) {
  describe(`fault ${fault.name}`, () => {
    const built = fault.build();
    for (const [engine, runEngine] of Object.entries(ENGINES)) {
      const todo = fault.todo?.[engine];
      const catches = fault.catches.includes(engine);
      it(`${engine} ${catches ? "names it" : "never calls it clean"}`, { todo }, async () => {
        const result = await runEngine(built);
        assert.notEqual(result.outcome, "error", `${engine} failed to run: ${result.err}`);
        for (const kind of fault.mustNot ?? []) assert.ok(!result.findings.some((found) => found.kind === kind), `${engine} reported ${kind}, which this fault rules out: ${summary(result)}`);
        if (!catches) {
          if (fault.expect.length > 0) assert.ok(!SILENT.has(result.outcome) || result.gaps.length > 0, `${engine} called a faulty Episode ${result.outcome} and named no gap: ${summary(result)}`);
          return;
        }
        for (const expected of fault.expect) assert.ok(matching(result, expected), `${engine} did not name ${JSON.stringify(expected)}: ${summary(result)}`);
        const level = worst(fault.expect);
        if (level === null) assert.ok(!["broken", "degraded"].includes(result.outcome), `${engine} flagged a healthy Episode ${result.outcome}: ${summary(result)}`);
        else assert.ok(OUTCOMES[level].includes(result.outcome), `${engine} reached ${result.outcome} for a fault whose worst finding is ${level}: ${summary(result)}`);
        if (fault.headline && engine === "call") assert.equal(result.findings.find((found) => found.level !== "note")?.kind, fault.headline, `the verdict line does not lead with ${fault.headline}: ${result.verdict}`);
      });
    }
  });
}

describe("platform traffic", () => {
  it("sweep keeps a synthetic prober's broken call apart from customer traffic", { todo: "no traffic class: a prober Tenant reads as a customer (audit section 4)" }, async () => {
    const { customer, prober } = proberAndCustomer();
    const result = await runSweep(customer, { others: [prober] });
    const probed = result.sweep.episodes.find((episode) => episode.id === prober.episodeId);
    assert.equal(probed?.traffic, "synthetic", "the prober's Episode is not marked synthetic");
    assert.equal(result.episode.traffic, "real");
  });
});
