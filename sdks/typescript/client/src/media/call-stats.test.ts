import { expect, it } from "vitest";
import { createCallStatsCollector, type CallStatsSample } from "./call-stats";

function report(rows: Record<string, unknown>[]): RTCStatsReport {
  return new Map(rows.map((row) => [String(row.id), row])) as unknown as RTCStatsReport;
}

function windowOf(sentBytes: number, receivedBytes: number): CallStatsSample {
  let at = 0;
  const recorded: CallStatsSample[] = [];
  const collector = createCallStatsCollector({ record: (draft) => recorded.push(draft.stats as CallStatsSample), interruption: () => null, now: () => at });
  const rows = (sent: number, received: number) => [
    { id: "out", type: "outbound-rtp", kind: "audio", bytesSent: sent, packetsSent: 0 },
    { id: "in", type: "inbound-rtp", kind: "audio", mid: "0", bytesReceived: received, packetsReceived: 0 },
  ];
  collector.observe(report(rows(1_000, 1_000)));
  at = 10_000;
  collector.observe(report(rows(1_000 + sentBytes, 1_000 + receivedBytes)));
  expect(recorded).toHaveLength(1);
  return recorded[0]!;
}

it("never reads a silent microphone's Opus DTX keep-alives as 0 kbps", () => {
  // 25 keep-alives of a few bytes in 10 s is 0.24 kbps, which rounding would turn into a sender that stopped.
  expect(windowOf(300, 300)).toMatchObject({ send_bitrate_kbps: 1, recv_bitrate_kbps: 1 });
});

it("reads 0 kbps only when no byte moved, and a full voice at its rate", () => {
  expect(windowOf(0, 0)).toMatchObject({ send_bitrate_kbps: 0, recv_bitrate_kbps: 0 });
  expect(windowOf(35_000, 35_000)).toMatchObject({ send_bitrate_kbps: 28, recv_bitrate_kbps: 28 });
});
