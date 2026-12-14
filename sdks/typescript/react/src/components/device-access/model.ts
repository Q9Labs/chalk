import type { ClientFailure } from "@q9labsai/chalk-client";

export type DeviceKind = "microphone" | "camera" | "screen";
export type BrowserName = "chrome" | "edge" | "safari" | "firefox";
export type Platform = "mac" | "windows" | "ios" | "android" | "other";
export type PermissionAnswer = "prompt" | "granted" | "denied" | "unknown";

export interface AccessEnvironment {
  readonly browser: BrowserName;
  readonly platform: Platform;
  /** The browser's own answer for this site. "unknown" when the browser cannot be asked. */
  readonly permission: PermissionAnswer;
}

/** The moments the card can show. Waiting and asking are not here: waiting has no card, and asking only happens on join. */
export type DeviceAccessReason =
  | { readonly kind: "blocked-browser"; readonly browser: BrowserName; readonly platform: Platform }
  | { readonly kind: "blocked-system"; readonly platform: Exclude<Platform, "ios" | "other">; readonly browser: BrowserName }
  /** iPhone and iPad browsers other than Safari ask iPhone Settings, one switch per browser app. */
  | { readonly kind: "blocked-app"; readonly browser: BrowserName }
  | { readonly kind: "busy"; readonly platform: Platform }
  | { readonly kind: "missing" }
  /** The remembered microphone or camera is gone, so the browser could not match it. */
  | { readonly kind: "unavailable" }
  /** The screen picker was closed or refused, which only a new attempt can change. */
  | { readonly kind: "screen-declined" };

/**
 * Whether the card stays up until the device is allowed. A blocked microphone or camera does: the person cannot use it until they change a setting,
 * so a click elsewhere or Escape leaves the card where it is. A busy or missing device and a declined screen share close as before.
 */
export function cardStays(device: DeviceKind, reason: DeviceAccessReason): boolean {
  return device !== "screen" && (reason.kind === "blocked-browser" || reason.kind === "blocked-system" || reason.kind === "blocked-app");
}

/**
 * Whether a failed command is shown by the card instead of a toast.
 * Screen sharing only ever has a permission failure here: the browser picker handles everything else.
 */
export function isDeviceAccessFailure(failure: ClientFailure, device: string | undefined): device is DeviceKind {
  if (device === "screen") return failure.code === "media.permission_denied";
  return (device === "microphone" || device === "camera") && (failure.code === "media.permission_denied" || failure.code === "media.device_busy" || failure.code === "media.device_not_found" || failure.code === "media.device_constraint_invalid");
}
