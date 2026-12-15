import assert from "node:assert/strict";
import test from "node:test";
import { parseArguments } from "./managed-release-arguments.mjs";

const base = [
  "--manifest",
  "release.json",
  "--environment",
  "nightly",
  "--region",
  "ap-southeast-1",
  "--instance-id",
  "i-0123456789abcdef0",
  "--document-name",
  "chalk-nightly-managed-episode-release",
  "--document-version",
  "1",
  "--parameter-prefix",
  "/chalk/nightly/managed-episode",
  "--request-id",
  "1.1.release",
  "--log-group-name",
  "/chalk/nightly/managed-episode",
];

test("the environment's dispatcher configuration is bound unless the deploy is a proof host's", () => {
  assert.equal(parseArguments(base).dispatcherConfigParameter, "/chalk/nightly/release/recorder.json");
  assert.equal(parseArguments([...base, "--no-dispatcher-binding"]).dispatcherConfigParameter, undefined);
});

test("the host is an EC2 instance or an SSM hybrid managed node, nothing else", () => {
  const withHost = (id) => base.map((value) => (value === "i-0123456789abcdef0" ? id : value));
  assert.equal(parseArguments(withHost("mi-0123456789abcdef0")).instanceId, "mi-0123456789abcdef0");
  for (const id of ["mi-0123456789abcdef", "mi-0123456789ABCDEF0", "m-0123456789abcdef0", "i-0123456789abcdef0 --x", "arn:aws:ssm:ap-southeast-1:123456789012:managed-instance/mi-0123456789abcdef0"]) {
    assert.throws(() => parseArguments(withHost(id)), /--instance-id is invalid/, id);
  }
});

test("a proof host cannot ask for a dispatcher configuration as well", () => {
  assert.throws(() => parseArguments([...base, "--no-dispatcher-binding", "--dispatcher-config-parameter", "/chalk/nightly/release/recorder.json"]), /cannot be combined/);
});
