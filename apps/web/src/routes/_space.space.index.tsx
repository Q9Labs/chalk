import { createFileRoute, redirect } from "@tanstack/react-router";

import { DashboardRequestError, loadSession } from "../lib/dashboard/client";
import { hasSignedInHint } from "../lib/signed-in-hint";

/**
 * Starting a call from the site: a signed-in person gets a call from their own account, the same as from the dashboard.
 * Everyone else gets the anonymous entrance. The session decides, not the signed-in hint: the entrance reads the session
 * for its name anyway, and a session without the hint would otherwise start an anonymous call.
 */
export const Route = createFileRoute("/_space/space/")({
  beforeLoad: async () => {
    try {
      await loadSession();
    } catch (error) {
      if (error instanceof DashboardRequestError && error.status === 401) return;
      // A visitor with no sign-in on this browser still gets the anonymous entrance when the session check fails.
      if (!hasSignedInHint()) return;
      throw error;
    }
    // Loaded here, not at the top: the dashboard's call-start code carries date formatting the call route never needs.
    const { newCallIntent, startCall } = await import("../components/dashboard/language-choice");
    const { call } = await startCall(newCallIntent());
    throw redirect({ to: "/dashboard/call/$spaceId/join", params: { spaceId: call.id }, replace: true });
  },
});
