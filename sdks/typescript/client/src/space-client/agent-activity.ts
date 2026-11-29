import type { Participant } from "./participant-types";

/** The activity badge of an Agent participant, or null for every other identity kind. */
export function agentActivity(participant: Participant): "listening" | "speaking" | null {
  if (participant.identityKind !== "agent") return null;
  return participant.media.microphone === "active" ? "speaking" : "listening";
}
