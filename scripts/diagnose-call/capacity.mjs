/**
 * What the node was asked to hold for one Episode against what it held: the size the Episode was booked at, the most seats it
 * had at once, the joins the node refused and why, the packet rate the node reserved for it and the rate it carried.
 *
 * The node reserves packets per second for uplinks and downlinks together (features/media/sfu/internal/media/admission.go), so
 * the carried rate adds the ingress counters of every published track to the transport's sent counters. Both are cumulative
 * since their track or session began, so the packets of a step are the difference of two rows of one counter, and the carried
 * rate of a minute is the packets of every step that ended in it over sixty seconds.
 */
import { attr } from "./rows.mjs";

/** @typedef {{ node: string | null, placement: string | null, booked: number | null, peak_seats: number, refused: Record<string, number>, reserved_pps: number | null, carried_pps: number | null }} Capacity */

const num = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));
const ms = (value) => (value ? Date.parse(String(value)) : NaN);

/** @param {{ episode: any, rows: readonly any[] }} call @param {readonly import("./seats.mjs").Seat[]} seats @returns {Capacity} */
export function capacityOf(call, seats) {
  const episode = call.episode;
  const refused = {};
  for (const row of call.rows.filter((one) => one.event === "sfu.admission.refused")) {
    const reason = String(attr(row, "reason") ?? "unknown");
    refused[reason] = (refused[reason] ?? 0) + 1;
  }
  const ceilings = call.rows.filter((row) => row.event === "sfu.camera.plan").map((row) => num(attr(row, "ceiling_packets")) ?? 0);
  return {
    node: episode ? (attr(episode, "media_plane_node") ?? null) : null,
    placement: episode ? (attr(episode, "placement_reason") ?? null) : null,
    booked: episode ? num(attr(episode, "expected_participants")) : null,
    peak_seats: peakSeats(seats),
    refused,
    reserved_pps: ceilings.length > 0 ? ceilings.reduce((a, b) => Math.max(a, b), 0) : null,
    carried_pps: carried(call.rows),
  };
}

/** The most seats in the call at one time, from when each joined to when it left. */
function peakSeats(seats) {
  const edges = seats.flatMap((seat) => {
    const from = ms(seat.joined_at);
    if (Number.isNaN(from)) return [];
    const to = ms(seat.left_at);
    return [
      [from, 1],
      [Number.isNaN(to) ? Infinity : to, -1],
    ];
  });
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let peak = 0;
  for (const [, step] of edges) {
    now += step;
    peak = Math.max(peak, now);
  }
  return peak;
}

/** The packets one counter row says were moved since its counter began, or null for a row that carries no counter. */
function counted(row) {
  if (row.event === "sfu.media.ingress") return num(attr(row, "packets"));
  if (row.event !== "sfu.media.transport") return null;
  const parts = ["sent_audio", "sent_video", "sent_repair", "sent_probe"].map((name) => num(attr(row, name)));
  return parts.every((part) => part === null) ? null : parts.reduce((sum, part) => sum + (part ?? 0), 0);
}

/** The highest packets per second the node carried for the Episode in any minute, or null when no counter moved twice. */
function carried(rows) {
  const last = new Map();
  const minutes = new Map();
  for (const row of rows.filter((one) => counted(one) !== null).sort((a, b) => a.time - b.time)) {
    const key = `${row.event}|${row.connection ?? ""}|${attr(row, "mid") ?? ""}`;
    const packets = /** @type {number} */ (counted(row));
    const before = last.get(key);
    last.set(key, { time: row.time, packets });
    if (!before || row.time <= before.time || packets < before.packets) continue;
    const minute = Math.floor(row.time / 60_000);
    minutes.set(minute, (minutes.get(minute) ?? 0) + packets - before.packets);
  }
  return minutes.size === 0 ? null : Math.round([...minutes.values()].reduce((a, b) => Math.max(a, b), 0) / 60);
}

/** One line for a person: booked against seats, reserved against carried, and the refusals. */
export function capacityLine(capacity) {
  const { node, placement, booked, peak_seats, refused, reserved_pps, carried_pps } = capacity;
  const refusals = Object.entries(refused).map(([reason, count]) => `${count} ${reason}`);
  return [
    `node ${node ?? "not logged"}${placement ? ` (${placement})` : ""}`,
    `booked ${booked ?? "not logged"}, peak ${peak_seats} seats`,
    `reserved ${reserved_pps === null ? "not logged" : `${reserved_pps} pps`}, carried ${carried_pps === null ? "not measured" : `${carried_pps} pps at the busiest minute`}`,
    refusals.length > 0 ? `refused ${refusals.join(", ")}` : "no join refused",
  ].join("; ");
}
