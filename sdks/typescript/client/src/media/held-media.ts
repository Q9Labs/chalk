import { CALL_STATS_WINDOW_MS } from "./call-stats";
import type { ConnectionMediaSnapshot } from "./plane";

/** Call-stats windows close every 10 s while the page runs. A longer wait between two of them means the page or the computer slept. */
const AWAKE_WINDOW_MS = 2 * CALL_STATS_WINDOW_MS;

export type HeldMedia = {
  /** Feed every media snapshot. */
  readonly observe: (media: Pick<ConnectionMediaSnapshot, "callStats" | "connection">) => void;
  /** True when the media connection has stayed live, and the page awake, from `wall` until now. Unproven is false. */
  readonly since: (wall: number) => boolean;
};

/**
 * Tells a person who never left from one who did, when the Sync connection was gone too long to say. Their sound and video travel on
 * a connection of their own: if it stayed live on a page that kept running, the others heard and saw them all along.
 */
export function createHeldMedia(now: () => number): HeldMedia {
  let from: number | null = null;
  let seenAt = 0;
  let seen: unknown;
  const awake = (at: number) => at >= seenAt && at - seenAt <= AWAKE_WINDOW_MS;
  return {
    observe: ({ callStats, connection }) => {
      const window = callStats?.at(-1);
      if (connection.phase !== "live") from = null;
      if (window === undefined || window === seen) return;
      seen = window;
      const at = now();
      if (connection.phase === "live" && (from === null || !awake(at) || window.window_ms > AWAKE_WINDOW_MS)) from = at;
      seenAt = at;
    },
    since: (wall) => from !== null && from <= wall && awake(now()),
  };
}
