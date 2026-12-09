import { DashboardRequestError } from "./client";

/** Use the SDK's HTTP access contract, rather than disguising denials as outages. */
export function dashboardAccessFailure(error: unknown): Response {
  // Room for the call is starting: hand the SDK the engine's wait, so the call waits calmly and joins again.
  if (error instanceof DashboardRequestError && error.code === "capacity_wait") return Response.json({ error: { code: "media.capacity_wait" } }, { status: 503, headers: { "Retry-After": String(error.retryAfterSeconds ?? 15) } });
  if (error instanceof DashboardRequestError && error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status)) return Response.json({ error: { code: error.code } }, { status: error.status });
  throw error;
}
