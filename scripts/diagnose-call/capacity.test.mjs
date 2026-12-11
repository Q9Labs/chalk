import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capacityLine, capacityOf } from "./capacity.mjs";

const T = Date.parse("2026-12-01T10:00:00Z");
const row = (event, seconds, attrs, connection = "c1") => ({ event, time: T + seconds * 1000, connection, attrs });
const seat = (joined, left) => ({ joined_at: new Date(T + joined * 1000).toISOString(), left_at: left === null ? null : new Date(T + left * 1000).toISOString() });

describe("capacity", () => {
  it("reads the booking, the peak seats, the refusals, the reservation and the busiest minute's carried rate", () => {
    const episode = { event: "db.episode", time: T, attrs: { media_plane_node: "sfu-a", placement_reason: "packed", expected_participants: "3" } };
    const rows = [
      row("sfu.camera.plan", 10, { ceiling_packets: 900 }),
      row("sfu.camera.plan", 20, { ceiling_packets: 1200 }),
      row("sfu.admission.refused", 30, { reason: "node_full" }),
      row("sfu.admission.refused", 40, { reason: "node_full" }),
      // one track's counter: 600 packets in the first minute, 6000 in the second
      row("sfu.media.ingress", 0, { mid: "0", packets: 0 }),
      row("sfu.media.ingress", 30, { mid: "0", packets: 300 }),
      row("sfu.media.ingress", 59, { mid: "0", packets: 600 }),
      row("sfu.media.ingress", 90, { mid: "0", packets: 3600 }),
      row("sfu.media.ingress", 119, { mid: "0", packets: 6600 }),
      // the transport's sent counters add the downlink: 1200 packets in the second minute
      row("sfu.media.transport", 61, { sent_audio: 0, sent_video: 0 }),
      row("sfu.media.transport", 110, { sent_audio: 200, sent_video: 1000 }),
    ];
    const capacity = capacityOf({ episode, rows: [episode, ...rows] }, [seat(0, 100), seat(10, null), seat(20, 50), seat(200, 300)]);
    assert.deepEqual(capacity, { node: "sfu-a", placement: "packed", booked: 3, peak_seats: 3, refused: { node_full: 2 }, reserved_pps: 1200, carried_pps: 120 });
    assert.match(capacityLine(capacity), /node sfu-a \(packed\); booked 3, peak 3 seats; reserved 1200 pps, carried 120 pps at the busiest minute; refused 2 node_full/u);
  });

  it("says what it could not read instead of guessing", () => {
    const capacity = capacityOf({ episode: null, rows: [] }, []);
    assert.deepEqual(capacity, { node: null, placement: null, booked: null, peak_seats: 0, refused: {}, reserved_pps: null, carried_pps: null });
    assert.equal(capacityLine(capacity), "node not logged; booked not logged, peak 0 seats; reserved not logged, carried not measured; no join refused");
  });
});
