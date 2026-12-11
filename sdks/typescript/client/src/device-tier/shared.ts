import type { DeviceCapability } from "./device-tier";

/**
 * The page's one capability, created by the first consumer that needs a tier (the noise suppression
 * chunk). Kept apart from the classifier so readers on the join path, such as the stats poll, cost
 * almost nothing until then.
 */
let shared: DeviceCapability | undefined;

export function peekDeviceCapability(): DeviceCapability | undefined {
  return shared;
}
/** Replaces the shared instance, for a native platform adapter or a test. */
export function setDeviceCapability(next: DeviceCapability | undefined): void {
  shared = next;
}

/** "cpu" when any local video layer is CPU-limited, otherwise the first layer's reason. */
export function qualityLimitationReason(report: RTCStatsReport): string | undefined {
  const reasons: string[] = [];
  report.forEach((stat: Record<string, unknown>) => {
    if (stat.type === "outbound-rtp" && (stat.kind ?? stat.mediaType) === "video" && typeof stat.qualityLimitationReason === "string") reasons.push(stat.qualityLimitationReason);
  });
  return reasons.includes("cpu") ? "cpu" : reasons[0];
}
