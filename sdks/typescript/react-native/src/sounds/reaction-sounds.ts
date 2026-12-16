import type { SpaceClient } from "@q9labsai/chalk-client";
import { playSound } from "./sounds";

/**
 * Plays the reaction sound when someone else sends a reaction, once per burst of new reactions,
 * like the web call. Your own reactions and the ones already showing when the call goes live stay
 * quiet. Returns the unsubscribe.
 */
export function watchReactionSounds(client: Pick<SpaceClient, "getSnapshot" | "subscribe">, soundsEnabled: () => boolean): () => void {
  let seen: ReadonlySet<string> | null = null;
  const check = () => {
    const { connection, reactions, self } = client.getSnapshot();
    if (connection.status !== "live") {
      seen = null;
      return;
    }
    const previous = seen;
    seen = new Set(reactions.active.map((reaction) => reaction.eventId));
    if (previous && reactions.active.some((reaction) => reaction.participantId !== self.participantId && !previous.has(reaction.eventId))) playSound("reaction", soundsEnabled());
  };
  check();
  return client.subscribe(check);
}
