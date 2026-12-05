import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { METRICS } from "./schema.mjs";

const baseline = JSON.parse(readFileSync(new URL("./metric-registry-baseline.json", import.meta.url), "utf8"));

test("metric ids stay stable and dotted", () => {
  for (const [id, unit] of Object.entries(baseline)) {
    assert.ok(Object.hasOwn(METRICS, id), `${id} was removed or renamed; add a new id instead`);
    assert.equal(METRICS[id].unit, unit, `${id} changed unit; add a new id instead`);
  }
  for (const id of Object.keys(METRICS)) assert.match(id, /^(?:[a-z0-9_-]+\.)+[a-z0-9_-]+$/u, `${id} is not a dotted lowercase metric id`);
});
