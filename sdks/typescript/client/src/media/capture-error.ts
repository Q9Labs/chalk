import type { TelemetryDraft, TelemetryEvent, TelemetrySink } from "../telemetry/types";
/** Capture failures describe the recovery, without exposing device labels. */
export function describeMediaCaptureError(cause: unknown) {
  const name = typeof cause === "object" && cause !== null && "name" in cause ? cause.name : undefined;
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return { code: "permission_denied", recoverable: true, message: "Camera or microphone permission was denied. Allow access in your device settings and try again." } as const;
    case "NotFoundError":
    case "DevicesNotFoundError":
      return { code: "device_not_found", recoverable: true, message: "No matching camera or microphone was found. Connect an input device or enter with that device off." } as const;
    case "NotReadableError":
    case "TrackStartError":
      return { code: "device_busy", recoverable: true, message: "The camera or microphone could not start. Close other apps using it and try again." } as const;
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return { code: "device_constraint_invalid", recoverable: true, message: "The selected camera or microphone is unavailable. Select another input device and try again." } as const;
    case "SecurityError":
    case "NotSupportedError":
      return { code: "unsupported_environment", recoverable: false, message: "Media capture is unavailable in this environment. Use a supported browser over HTTPS or the native app." } as const;
    default:
      return { code: "media_capture_failed", recoverable: true, message: "Media capture failed. Try again or enter with devices off." } as const;
  }
}

/** Chrome reports an operating-system refusal as a NotAllowedError whose message ends "by system". Other browsers give no such signal, so absence means unknown, not browser. */
export function permissionBlockOf(cause: unknown): "system" | undefined {
  for (let depth = 0, current = cause; depth < 4 && current instanceof Error; depth++, current = current.cause) {
    if (current.name === "NotAllowedError" && /by system/i.test(current.message)) return "system";
  }
  return undefined;
}

type ErrorName = NonNullable<TelemetryEvent["error_name"]>;
const ERROR_NAMES: readonly ErrorName[] = ["NotAllowedError", "NotReadableError", "NotFoundError", "OverconstrainedError", "AbortError", "SecurityError", "InvalidStateError", "OperationError", "NotSupportedError", "TypeError", "unknown"];
/** Names older browsers still throw. */
const ERROR_ALIASES: Readonly<Record<string, ErrorName>> = { PermissionDeniedError: "NotAllowedError", DevicesNotFoundError: "NotFoundError", TrackStartError: "NotReadableError", ConstraintNotSatisfiedError: "OverconstrainedError" };

type RefusalMessage = NonNullable<TelemetryEvent["error_message"]>;
type PermissionQueryState = NonNullable<TelemetryEvent["permission_query_state"]>;
/** Browser refusal messages, matched to closed labels so a message never crosses as text. */
const REFUSAL_MESSAGES: ReadonlyArray<readonly [RegExp, RefusalMessage]> = [
  [/by system/i, "permission_denied_by_system"],
  [/dismissed/i, "permission_dismissed"],
  [/not allowed by the user agent/i, "not_allowed_by_user_agent"],
  [/^permission denied$/i, "permission_denied"],
];
const PERMISSION_QUERY_TIMEOUT_MS = 1000;

/**
 * A device that would not open. Only the error's name and closed labels cross, never its message, a device label or an id.
 * A refusal also says which kind of message the browser gave and whether the page ran inside another page's frame,
 * whose `allow` attribute can refuse a device the browser itself permits.
 */
export function deviceFailedEvent(cause: unknown, deviceKind: NonNullable<TelemetryEvent["device_kind"]>): TelemetryDraft {
  const errorName = errorNameOf(cause);
  if (errorName !== "NotAllowedError") return { type: "device_failed", error_name: errorName, device_kind: deviceKind, permission_state: "unknown" };
  const framed = inIframe();
  return { type: "device_failed", error_name: errorName, device_kind: deviceKind, permission_state: "denied", error_message: refusalMessageOf(cause), ...(framed === undefined ? {} : { in_iframe: framed }) };
}

const repeatedRefusals = new WeakSet<object>();

/** A refusal the browser already gave and the SDK repeated locally, so the attempt never reached the browser and is not a new failure. */
export function repeatedRefusal(original: unknown): DOMException {
  const message = original instanceof Error ? original.message : "Permission denied";
  const repeat = new DOMException(message, "NotAllowedError");
  repeatedRefusals.add(repeat);
  return repeat;
}

/**
 * Records a device that would not open, unless the SDK only repeated an earlier refusal.
 * A refused microphone or camera waits for the browser's permission answer first, because "granted" next to a refusal
 * points at the operating system or an embedding page rather than the browser setting.
 */
export function recordDeviceFailure(telemetry: Pick<TelemetrySink, "record"> | undefined, cause: unknown, device: NonNullable<TelemetryEvent["device_kind"]>): void {
  if (!telemetry || (typeof cause === "object" && cause !== null && repeatedRefusals.has(cause))) return;
  const event = deviceFailedEvent(cause, device);
  const permissions = globalThis.navigator?.permissions;
  if (event.error_name !== "NotAllowedError" || (device !== "microphone" && device !== "camera")) return telemetry.record(event);
  if (!permissions) return telemetry.record({ ...event, permission_query_state: "unknown" });
  void queryPermission(permissions, device).then((state) => telemetry.record({ ...event, permission_query_state: state }));
}

async function queryPermission(permissions: Permissions, device: "microphone" | "camera"): Promise<PermissionQueryState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"unknown">((resolve) => (timer = setTimeout(() => resolve("unknown"), PERMISSION_QUERY_TIMEOUT_MS)));
  try {
    const state = await Promise.race([
      permissions.query({ name: device as PermissionName }).then(
        (status) => status.state,
        () => "unknown" as const,
      ),
      timeout,
    ]);
    return state === "granted" || state === "denied" || state === "prompt" ? state : "unknown";
  } finally {
    clearTimeout(timer);
  }
}

function refusalMessageOf(cause: unknown): RefusalMessage {
  for (let depth = 0, current = cause; depth < 4 && current instanceof Error; depth++, current = current.cause) {
    if (current.name !== "NotAllowedError" && current.name !== "PermissionDeniedError") continue;
    const message = current.message.trim();
    if (message === "") return "empty";
    return REFUSAL_MESSAGES.find(([pattern]) => pattern.test(message))?.[1] ?? "other";
  }
  return "other";
}

/** Undefined outside a browser page, such as in the Node client. */
function inIframe(): boolean | undefined {
  const page = globalThis.window;
  return page === undefined ? undefined : page.self !== page.top;
}

/** Records a device that would not open, then rethrows the cause unchanged. */
export function failCapture(telemetry: Pick<TelemetrySink, "record"> | undefined, cause: unknown, device: NonNullable<TelemetryEvent["device_kind"]>): never {
  recordDeviceFailure(telemetry, cause, device);
  throw cause;
}

function errorNameOf(cause: unknown): ErrorName {
  for (let depth = 0, current = cause; depth < 4 && typeof current === "object" && current !== null; depth += 1, current = "cause" in current ? current.cause : undefined) {
    const name = "name" in current && typeof current.name === "string" ? (ERROR_ALIASES[current.name] ?? current.name) : "";
    const known = ERROR_NAMES.find((candidate) => candidate === name);
    if (known) return known;
  }
  return "unknown";
}
