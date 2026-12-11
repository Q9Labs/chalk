import type { DeviceCapability } from "./device-tier";

/**
 * The page's one capability, created by the first consumer that needs a tier (the noise suppression
 * chunk). Kept apart from the classifier so readers on the join path, such as the stats poll, cost
 * almost nothing until then: they hand their stats to the capability, which reads them.
 */
let shared: DeviceCapability | undefined;

export function peekDeviceCapability(): DeviceCapability | undefined {
  return shared;
}
/** Replaces the shared instance, for a native platform adapter or a test. */
export function setDeviceCapability(next: DeviceCapability | undefined): void {
  shared = next;
}
