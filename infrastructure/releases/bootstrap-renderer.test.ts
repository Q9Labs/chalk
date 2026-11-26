import assert from "node:assert/strict";
import { test } from "node:test";
import { bootstrapInputsMatchCheckpoint, validateBootstrapResources, type BootstrapResourceRow } from "./bootstrap-renderer.ts";

const types: Record<string, string> = {
  ExecutionRole: "AWS.IAM.Role",
  Logs: "AWS.Logs.LogGroup",
  Function: "Chalk.Lambda.VersionedFunction",
  Errors: "AWS.CloudWatch.Alarm",
  Throttles: "AWS.CloudWatch.Alarm",
  AsyncEventsDropped: "AWS.CloudWatch.Alarm",
};
const rows = (actions: Record<string, string>): BootstrapResourceRow[] =>
  Object.entries(types).map(([resource, type]) => ({ action: actions[resource] ?? "create", resource: { FQN: resource, Type: type } }));

test("fresh production bootstrap is complete and create-only", () => {
  assert.doesNotThrow(() => validateBootstrapResources(rows({}), false));
  for (const action of ["noop", "update", "replace", "delete", "adopted"]) {
    assert.throws(() => validateBootstrapResources(rows({ Function: action }), false), /create-only/);
  }
});

test("an interrupted bootstrap resumes after its first checkpoint", () => {
  const interrupted = rows({ ExecutionRole: "noop", Logs: "update", Function: "create" });
  assert.doesNotThrow(() => validateBootstrapResources(interrupted, true));
  for (const action of ["replace", "delete", "adopted"]) {
    assert.throws(() => validateBootstrapResources(rows({ Function: action }), true), /resume/);
  }
});

test("bootstrap still requires the full renderer resource set", () => {
  assert.throws(() => validateBootstrapResources(rows({}).slice(1), true), /resource set/);
  const extra = [...rows({}), { action: "create", resource: { FQN: "Unexpected", Type: "AWS.IAM.Role" } }];
  assert.throws(() => validateBootstrapResources(extra, true), /resource set/);
});

test("interrupted bootstrap inputs must match the saved function checkpoint", () => {
  const checkpoint = [{ resource: { FQN: "Function", Type: "Chalk.Lambda.VersionedFunction" }, state: { status: "creating", props: { tags: { chalk_release_id: "release-a" }, code: { sha256: "sha-a" } } } }];
  assert.equal(bootstrapInputsMatchCheckpoint(checkpoint, { release_id: "release-a", artifact_sha256_base64: "sha-a" }), true);
  assert.equal(bootstrapInputsMatchCheckpoint(checkpoint, { release_id: "release-b", artifact_sha256_base64: "sha-a" }), false);
  assert.equal(bootstrapInputsMatchCheckpoint(checkpoint, { release_id: "release-a", artifact_sha256_base64: "sha-b" }), false);
});
