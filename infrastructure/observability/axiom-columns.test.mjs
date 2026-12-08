// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { measure, render } from "./axiom-columns.mjs";

const generated = { log_dataset: "synthetic-logs", field_limit: 10, evidence_columns: ["episode_id", "connection_id", "media_connection_id"] };
/** @param {string[]} names @param {number} [status] @returns {typeof fetch} */
function axiom(names, status = 200) {
  return async () => new Response(JSON.stringify(names.map((name) => ({ name, type: "string" }))), { status });
}

test("the real column count is measured against the field limit, and the check trips at 90%", async () => {
  const quiet = await measure({ token: "t", generated, fetchImpl: axiom(["_time", "attributes.episode_id", "attributes.connection_id"]) });
  assert.equal(quiet.over, false);
  assert.deepEqual(render(quiet), ["axiom dataset=synthetic-logs columns=3 limit=10 used=30%", "evidence columns 2/3 present; not seen yet: media_connection_id"]);
  const full = await measure({ token: "t", generated, fetchImpl: axiom(Array.from({ length: 9 }, (_, index) => `attributes.f${index}`)) });
  assert.equal(full.over, true);
  assert.match(render(full)[0], /used=90% over 90%$/u);
});

test("an Axiom error is an error, never an empty dataset", async () => {
  await assert.rejects(measure({ token: "t", generated, fetchImpl: axiom([], 403) }), /Axiom answered 403/u);
});
