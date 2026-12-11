import { afterEach, expect, it, vi } from "vitest";
import { recordDeviceFailure, repeatedRefusal } from "./capture-error";
import type { TelemetryDraft } from "../telemetry/types";

afterEach(() => vi.unstubAllGlobals());

function framedPage(answer: Promise<{ state: string }>) {
  vi.stubGlobal("window", { self: {}, top: {} });
  vi.stubGlobal("navigator", { permissions: { query: () => answer } });
}

it("says a framed page's microphone was refused by the system while the browser reports it granted", async () => {
  framedPage(Promise.resolve({ state: "granted" }));
  const events: TelemetryDraft[] = [];
  recordDeviceFailure({ record: (event) => events.push(event) }, new DOMException("Permission denied by system", "NotAllowedError"), "microphone");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toEqual({ type: "device_failed", error_name: "NotAllowedError", device_kind: "microphone", permission_state: "denied", error_message: "permission_denied_by_system", permission_query_state: "granted", in_iframe: true });
});

it.each([
  ["Permission denied", "permission_denied"],
  ["Permission dismissed", "permission_dismissed"],
  ["The request is not allowed by the user agent or the platform in the current context.", "not_allowed_by_user_agent"],
  ["", "empty"],
  ["Something about Studio AirPods", "other"],
])("sorts the refusal message %j into %s, never sending the text", async (message, label) => {
  framedPage(Promise.resolve({ state: "denied" }));
  const events: TelemetryDraft[] = [];
  recordDeviceFailure({ record: (event) => events.push(event) }, new DOMException(message, "NotAllowedError"), "camera");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({ error_message: label, permission_query_state: "denied" });
  expect(JSON.stringify(events[0])).not.toContain("AirPods");
});

it("records unknown when the browser cannot be asked about the permission", async () => {
  vi.stubGlobal("window", { self: {}, top: {} });
  vi.stubGlobal("navigator", { permissions: { query: () => Promise.reject(new TypeError("camera is not a valid permission name")) } });
  const events: TelemetryDraft[] = [];
  recordDeviceFailure({ record: (event) => events.push(event) }, new DOMException("Permission denied", "NotAllowedError"), "camera");
  await vi.waitFor(() => expect(events).toMatchObject([{ permission_query_state: "unknown" }]));
});

it("leaves the refusal fields off a missing device, and records a repeated refusal only once", async () => {
  vi.stubGlobal("window", undefined);
  vi.stubGlobal("navigator", undefined);
  const events: TelemetryDraft[] = [];
  const telemetry = { record: (event: TelemetryDraft) => events.push(event) };
  recordDeviceFailure(telemetry, new DOMException("Requested device not found", "NotFoundError"), "microphone");
  const refusal = new DOMException("Permission denied", "NotAllowedError");
  recordDeviceFailure(telemetry, refusal, "microphone");
  recordDeviceFailure(telemetry, repeatedRefusal(refusal), "microphone");
  await vi.waitFor(() => expect(events).toHaveLength(2));
  expect(events).toEqual([
    { type: "device_failed", error_name: "NotFoundError", device_kind: "microphone", permission_state: "unknown" },
    { type: "device_failed", error_name: "NotAllowedError", device_kind: "microphone", permission_state: "denied", error_message: "permission_denied", permission_query_state: "unknown" },
  ]);
});
