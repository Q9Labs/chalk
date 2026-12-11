import assert from "node:assert/strict";
import { test } from "node:test";
import { Unowned } from "alchemy/AdoptPolicy";
import { keepRecordedDroplets } from "./digitalocean-recorder-pools.ts";

const firewall = (dropletIds: number[]) => ({ firewallId: "fw", name: "chalk-recorder-capture-production", dropletIds });

test("pool nodes the runtime attached keep the recorded Droplet list, so drift stays quiet", () => {
  const live = firewall([101, 102]);
  const kept = keepRecordedDroplets(live, []);
  assert.deepEqual(kept?.dropletIds, []);
  assert.deepEqual(live.dropletIds, [101, 102]);
  assert.equal(kept?.firewallId, live.firewallId);
});

test("a firewall with no recorded state or no live read is left alone", () => {
  const live = firewall([101]);
  assert.equal(keepRecordedDroplets(live, undefined), live);
  assert.equal(keepRecordedDroplets(undefined, []), undefined);
});

test("keeping the recorded Droplets preserves an ownership refusal", () => {
  const kept = keepRecordedDroplets(Unowned(firewall([101])), []);
  assert.deepEqual(kept?.dropletIds, []);
  assert.equal(Unowned.is(kept), true);
});
