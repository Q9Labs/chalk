// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eventOf, observationsFromRows } from "./rows.mjs";
import { unwrapRow } from "../live/world.mjs";

const EPISODE = "0f8fad5b-d9cb-469f-a165-70867728950e";
/** A row as a kernel's `send` writes it: the record kind and the event name, no `event` field. */
const kernelRow = { kind: "fact", name: "sync.episode.ended", event_id: "5d0c2a52-6f1e-4f7a-9c1b-2f4c8e7a00a1", seq: 7, episode_id: EPISODE, end_reason: "maximum_duration", est_server_ms: 1795600000000, clock_state: "server" };

describe("the row adapter", () => {
  it("reads a kernel row's event from its name, so a fixture row and a live row witness the same fact", () => {
    const live = unwrapRow({ _time: "2026-11-20T10:00:00Z", service: { name: "chalk-sync" }, attributes: kernelRow });
    for (const row of [kernelRow, live]) {
      const { observations, dropped } = observationsFromRows([row]);
      assert.deepEqual(dropped, []);
      assert.equal(observations.length, 1);
      assert.equal(observations[0].fact, "end.episode");
      assert.equal(observations[0].claim, "maximum_duration");
      assert.equal("name" in observations[0].value || "kind" in observations[0].value, false);
    }
  });

  it("reads a row's event from its name only, and from no name whose kind is not a registry record kind", () => {
    assert.equal(eventOf({ event: "client.call_ended", kind: "fact", name: "sync.episode.ended" }), "sync.episode.ended");
    assert.equal(eventOf({ event: "sync.episode.ended", end_reason: "maximum_duration" }), undefined);
    assert.equal(eventOf({ kind: "log", name: "sync.episode.ended" }), undefined);
    assert.deepEqual(observationsFromRows([{ ...kernelRow, kind: "log" }]).observations, []);
  });

  it("cites a server's legacy log line by its Axiom row and times it by the server's own clock, but never a client's legacy row", () => {
    const line = unwrapRow({ _time: "2026-11-20T10:00:00.123456789Z", _rowId: "0abc:1", service: { name: "chalk-sfu" }, attributes: { event: "sfu.publication.held", episode_id: EPISODE, participant_id: "pt-1", source: "microphone", media_kind: "audio", held: false, unmute_seq: 1 } });
    const { observations, dropped } = observationsFromRows([line]);
    assert.deepEqual(dropped, []);
    assert.equal(observations[0].id, "0abc:1");
    assert.deepEqual(observations[0].window, { from_ms: Date.parse("2026-11-20T10:00:00.123Z"), to_ms: Date.parse("2026-11-20T10:00:00.123Z") });
    assert.equal(observations[0].query, 'axiom <api-log-dataset> | where _rowId == "0abc:1"');
    assert.equal("_time" in observations[0].value || "_rowId" in observations[0].value, false);
    // A client's legacy row reached Axiom when the API received it, so its _time is not when it happened.
    const client = unwrapRow({ _time: "2026-11-20T10:00:00Z", _rowId: "0abc:2", attributes: { event: "sdk.telemetry", type: "call_ended", end_reason: "left", episode_id: EPISODE, event_id: "5d0c2a52-6f1e-4f7a-9c1b-2f4c8e7a00a2" } });
    assert.deepEqual(
      observationsFromRows([client]).dropped.map((d) => d.why),
      ["no est_server_ms, so its time is unknown"],
    );
  });

  it("reads a row an older SDK still writes through its event's legacy match in the registry", () => {
    assert.equal(eventOf({ event: "sdk.telemetry", type: "call_ended", end_reason: "left" }), "client.call_ended");
    assert.equal(eventOf({ event: "sdk.telemetry", type: "audio_receive_stuck" }), undefined);
  });

  it("places a client's legacy diagnostic between the start of its Episode and when the API received it, whatever its upload waited", () => {
    const received = Date.parse("2026-12-08T08:14:08Z");
    const row = {
      event: "sdk.telemetry",
      type: "sync_connect_failed",
      event_id: "0c000000-0000-4000-8000-0000000000e1",
      episode_id: "0c000000-0000-4000-8000-000000000001",
      participant_id: "0c000000-0000-4000-8000-0000000000a1",
      code: "sync_start_failed",
      close_code: "1006",
      duration_ms: 8_528,
      elapsed_ms: 30_197,
      received_at: new Date(received).toISOString(),
    };
    const opened = received - 3_600_000;
    const { observations, dropped } = observationsFromRows([row], { earliest_ms: opened });
    assert.deepEqual(dropped, []);
    assert.equal(observations[0].fact, "join.sync_dial");
    assert.deepEqual(observations[0].window, { from_ms: opened, to_ms: received }, "an outbox can hold a row longer than the page had run, and the socket's own duration is not the row's window");
    assert.deepEqual(observationsFromRows([row]).dropped.length, 1, "with no Episode start the row has no lower bound, so it is not placed");
    assert.equal(observations[0].value.close_code, "1006");
  });

  it("joins a row that names its media connection by the older connection_id on the same subject as one that says media_connection_id", () => {
    const connection = "c0ffee00-0000-4000-8000-000000000001";
    const subjects = [{ media_connection_id: connection }, { connection_id: connection }].map((ids) => observationsFromRows([{ ...kernelRow, ...ids }]).observations[0]);
    for (const observation of subjects) {
      assert.equal(observation.subject.connection, connection);
      assert.equal("connection_id" in observation.value, false, "an id places the row; it is not a measured value");
    }
  });
});
