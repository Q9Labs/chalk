import type { ActiveReaction } from "@q9labsai/chalk-client";

/** How long a reaction shows on its sender's tile. */
export const TILE_REACTION_MS = 2000;

export interface TileReaction {
  readonly emoji: string;
  /** The same emoji sent again inside the window collapses into one badge with a count. */
  readonly count: number;
}

/** Each sender's latest reaction from the last {@link TILE_REACTION_MS}, and when the first of them runs out. */
export function tileReactions(active: readonly ActiveReaction[], now: number): { readonly badges: ReadonlyMap<string, TileReaction>; readonly wakeInMs?: number } {
  const badges = new Map<string, TileReaction>();
  let wakeInMs: number | undefined;
  const recent = active.map((reaction) => ({ reaction, at: Date.parse(reaction.occurredAt) })).filter(({ at }) => now - at < TILE_REACTION_MS);
  for (const { reaction, at } of recent.sort((a, b) => a.at - b.at)) {
    const previous = badges.get(reaction.participantId);
    badges.set(reaction.participantId, { emoji: reaction.reaction, count: previous?.emoji === reaction.reaction ? previous.count + 1 : 1 });
    wakeInMs = Math.min(wakeInMs ?? Infinity, at + TILE_REACTION_MS - now);
  }
  return { badges, wakeInMs };
}
