import assert from "node:assert/strict";
import { test } from "node:test";
import { sfuBootstrapMatches } from "./bootstrap-sfu.ts";

const row = (FQN: string, Type: string, action = "create") => ({ action, resource: { FQN, Type } });
const node = row("Node", "Chalk.DigitalOcean.SfuDroplet");
const firewall = row("Firewall", "DigitalOcean.Firewall");

test("an SFU bootstrap creates exactly its Droplet and firewall", () => {
  assert.equal(sfuBootstrapMatches([node, firewall]), true);
  assert.equal(sfuBootstrapMatches([node]), false);
  assert.equal(sfuBootstrapMatches([node, row("Firewall", "DigitalOcean.Firewall", "update")]), false);
  assert.equal(sfuBootstrapMatches([row("Node", "Chalk.DigitalOcean.SfuDroplet", "replace"), firewall]), false);
  assert.equal(sfuBootstrapMatches([node, firewall, row("Extra", "DigitalOcean.Firewall")]), false);
});
