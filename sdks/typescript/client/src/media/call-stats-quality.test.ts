import { describe, expect, it } from "vitest";
import { createCallStatsCollector } from "./call-stats";

const report = (...stats: Record<string, unknown>[]) => new Map(stats.map((stat, index) => [String(index), stat])) as unknown as RTCStatsReport;

describe("the quality limitation the device tier watchdog reads", () => {
  it("reports cpu when any local video layer is CPU-limited, and nothing when no video is sent", () => {
    const seen: (string | undefined)[] = [];
    const collector = createCallStatsCollector({ record: () => {}, interruption: () => null, qualityLimitation: (reason) => seen.push(reason), now: () => 0 });
    collector.observe(report({ type: "outbound-rtp", kind: "video", qualityLimitationReason: "bandwidth" }, { type: "outbound-rtp", kind: "video", qualityLimitationReason: "cpu" }));
    collector.observe(report({ type: "outbound-rtp", kind: "video", qualityLimitationReason: "none" }, { type: "outbound-rtp", kind: "audio" }));
    collector.observe(report({ type: "outbound-rtp", kind: "audio" }));
    expect(seen).toEqual(["cpu", "none", undefined]);
  });
});
