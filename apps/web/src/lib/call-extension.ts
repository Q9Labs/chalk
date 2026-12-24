import type { SpaceClient } from "@q9labsai/chalk-client";
import { useEffect, useState } from "react";

/** How much time one press of the host's button adds to a call. */
export const EXTENSION_MINUTES = 30;
const EXTENSION_TIMEOUT_MS = 30_000;

/**
 * The host's "Add 30 min" button for a call's time limit, and the line beside it. `available` says whether this
 * person may extend and the call is still below its longest length; the button waits for the new deadline to arrive.
 */
export function useCallExtension(client: SpaceClient, deadline: string | null | undefined, available: boolean) {
  const [extension, setExtension] = useState<"idle" | "pending" | "failed">("idle");
  useEffect(() => {
    setExtension("idle");
  }, [deadline]);
  useEffect(() => {
    if (extension !== "pending") return;
    const timer = window.setTimeout(() => setExtension("failed"), EXTENSION_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [extension]);
  const extend = async () => {
    if (extension === "pending" || !deadline || !available) return;
    setExtension("pending");
    try {
      await client.extendEpisode(EXTENSION_MINUTES);
    } catch {
      setExtension("failed");
    }
  };
  return {
    message: extension === "pending" ? "Adding time…" : extension === "failed" ? "Couldn’t add time. Try again." : "Need more time?",
    action: deadline && available && extension !== "pending" ? { label: `Add ${EXTENSION_MINUTES} min`, onClick: () => void extend(), addsTime: true } : undefined,
  };
}
