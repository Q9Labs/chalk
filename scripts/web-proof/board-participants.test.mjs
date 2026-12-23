import assert from "node:assert/strict";
import { test } from "node:test";
import { boardFrameLine } from "./board-participants.mjs";

test("a board frame in the job log keeps what opened the board and drops the token and the drawing", () => {
  assert.equal(boardFrameLine(JSON.stringify({ type: "hello", token: "secret" })), '{"type":"hello"}');
  assert.equal(boardFrameLine(JSON.stringify({ type: "snapshot_page", revision: "1", elements: [{ id: "a" }] })), '{"type":"snapshot_page","revision":"1"}');
  assert.equal(boardFrameLine(JSON.stringify({ type: "presentation_updated", presenting: true, revision: "1", presenter_id: "p" })), '{"type":"presentation_updated","presenting":true,"revision":"1"}');
  assert.equal(boardFrameLine(JSON.stringify({ type: "view_ack", input_id: "1" })), null);
});
