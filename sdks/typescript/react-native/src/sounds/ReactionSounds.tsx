import { useEffect, useRef } from "react";
import { usePreferences } from "../frame/preferences";
import { useConnection, useReactions, useSelf } from "../hooks/space-hooks";
import { playSound } from "./sounds";

/**
 * Plays the reaction sound when someone else sends a reaction, once per burst of new reactions,
 * like the web call. Your own reactions and the ones already showing when the call goes live stay quiet.
 */
export function ReactionSounds(): null {
  const { active } = useReactions();
  const self = useSelf();
  const live = useConnection().status === "live";
  const { soundsEnabled } = usePreferences();
  const seen = useRef<ReadonlySet<string> | null>(null);
  const enabled = useRef(soundsEnabled);
  enabled.current = soundsEnabled;

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [transition] Sound once for reactions that arrive while live; the first live snapshot only records what is already showing.
  useEffect(() => {
    if (!live) {
      seen.current = null;
      return;
    }
    const previous = seen.current;
    seen.current = new Set(active.map((reaction) => reaction.eventId));
    if (previous && active.some((reaction) => reaction.participantId !== self.participantId && !previous.has(reaction.eventId))) playSound("reaction", enabled.current);
  }, [active, live, self.participantId]);
  return null;
}
