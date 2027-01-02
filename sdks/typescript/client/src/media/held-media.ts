import { CALL_STATS_WINDOW_MS } from "./call-stats";
import type { ConnectionMediaSnapshot } from "./plane";

/** Call-stats windows close every 10 s while the page runs. A longer wait between two of them means the page or the computer slept. */
const AWAKE_WINDOW_MS = 2 * CALL_STATS_WINDOW_MS;

export type HeldMedia = {
  /** Feed every media snapshot. */
  readonly observe: (media: Pick<ConnectionMediaSnapshot, "callStats" | "connection">) => void;
  /** Call just before a renewed access grant replaces a live media connection. */
  readonly renewing: () => void;
  /** True when the media connection has stayed live, and the page awake, from `wall` until now. Unproven is false. */
  readonly since: (wall: number) => boolean;
};

/**
 * Tells a person who never left from one who did, when the Sync connection was gone too long to say. Their sound and video travel on
 * a connection of their own: if it stayed live on a page that kept running, the others heard and saw them all along. An outage longer
 * than an access grant ends with a renewed one, which replaces that connection. The swap is the client's own, so it does not count as a loss.
 */
export function createHeldMedia(now: () => number): HeldMedia {
  let from: number | null = null;
  let seenAt = 0;
  let seen: unknown;
  let renewing = false;
  const awake = (at: number) => at >= seenAt && at - seenAt <= AWAKE_WINDOW_MS;
  const follow = (live: boolean) => {
    if (!live) {
      if (!renewing) from = null;
      return;
    }
    // The new connection's first window is a whole one away, so the wait for it starts here.
    if (renewing && awake(now())) seenAt = now();
    renewing = false;
  };
  return {
    observe: ({ callStats, connection }) => {
      const window = callStats?.at(-1);
      const live = connection.phase === "live";
      follow(live);
      if (window === undefined || window === seen) return;
      seen = window;
      const at = now();
      const slept = !awake(at) || window.window_ms > AWAKE_WINDOW_MS;
      if (!live && slept) from = null;
      if (live && (from === null || slept)) from = at;
      seenAt = at;
    },
    renewing: () => {
      renewing = from !== null;
    },
    since: (wall) => from !== null && from <= wall && awake(now()),
  };
}
