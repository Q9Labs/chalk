import assert from "node:assert/strict";
import test from "node:test";
import { failedSignalingRequests } from "./long-call-failures.mjs";

const startedAtMs = Date.parse("2026-11-10T02:00:00Z");

test("a failed signaling request names its guest, operation, browser error and call offset", () => {
  const at = (ms) => new Date(startedAtMs + ms).toISOString();
  const networks = [
    [{ type: "signaling-request", operation: "signal", at: at(1000) }],
    [],
    [
      { type: "request-failed", operation: "signal", error: "net::ERR_ABORTED", at: at(412_400) },
      { type: "signaling-response", operation: "tracks", status: 200, at: at(500_000) },
      { type: "request-failed", operation: "access-grant", error: "request_failed", at: at(598_000) },
    ],
  ];
  assert.deepEqual(failedSignalingRequests(networks, startedAtMs), ["G3 signal net::ERR_ABORTED at +412s", "G3 access-grant request_failed at +598s"]);
  assert.deepEqual(failedSignalingRequests([[], []], startedAtMs), []);
});
