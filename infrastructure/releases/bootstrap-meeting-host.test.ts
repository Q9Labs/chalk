import assert from "node:assert/strict";
import { test } from "node:test";
import { meetingHostBootstrapMatches } from "./bootstrap-meeting-host.ts";

const row = (FQN: string, Type: string, action = "create") => ({ action, resource: { FQN, Type } });
const rows = [
  row("Node", "Chalk.DigitalOcean.SfuDroplet"),
  row("Firewall", "DigitalOcean.Firewall"),
  row("Address", "DigitalOcean.ReservedIp"),
  row("AddressAssignment", "DigitalOcean.ReservedIpAssignment"),
  row("TrustAnchor", "AWS.RolesAnywhere.TrustAnchor"),
  row("Profile", "AWS.RolesAnywhere.Profile"),
];

test("a meeting host bootstrap creates exactly its six resources", () => {
  assert.equal(meetingHostBootstrapMatches(rows), true);
  assert.equal(meetingHostBootstrapMatches(rows.slice(1)), false);
  assert.equal(meetingHostBootstrapMatches([...rows, row("Extra", "DigitalOcean.Firewall")]), false);
  assert.equal(meetingHostBootstrapMatches(rows.map((value, index) => (index === 0 ? { ...value, action: "replace" } : value))), false);
  assert.equal(meetingHostBootstrapMatches(rows.map((value, index) => (index === 4 ? row("TrustAnchor", "AWS.IAM.Role") : value))), false);
});
