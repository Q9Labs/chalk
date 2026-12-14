import type { Participant } from "../participant-grid/ParticipantGrid";
import { screenShareItemId } from "../stage/stage-items";

/** Who the floating call window shows: a person's camera or avatar, a person's shared screen, or the local person alone. */
export type PopOutSubject = { readonly kind: "person"; readonly tile: Participant } | { readonly kind: "screen"; readonly tile: Participant } | { readonly kind: "alone"; readonly tile: Participant | undefined };

/**
 * Picks what the floating window shows. A pin wins, because the person chose it. A shared screen comes next, because in a
 * lesson it is what everyone is looking at. Then the person speaking, then whoever was shown last, so the window does not
 * jump when the room goes quiet. Then someone with their camera on, then anyone. With nobody else here it shows the local person.
 */
export function popOutSubject(tiles: readonly Participant[], pinnedId: string | null, previousId: string | null): PopOutSubject {
  const remote = tiles.filter((tile) => !tile.isLocal && !tile.isOwnDevice);
  const screens = remote.filter((tile) => tile.isScreenSharing && (tile.screenShareTrack || tile.screenSharePublicationId));
  // The stage pins a person by their id and a shared screen by its own item id.
  const pinnedScreen = pinnedId === null ? undefined : screens.find((tile) => screenShareItemId(tile.id) === pinnedId);
  if (pinnedScreen) return { kind: "screen", tile: pinnedScreen };
  const pinned = pinnedId === null ? undefined : remote.find((tile) => tile.id === pinnedId);
  if (pinned) return { kind: "person", tile: pinned };
  const sharing = screens[0];
  if (sharing) return { kind: "screen", tile: sharing };
  const chosen = remote.find((tile) => tile.isActiveSpeaker) ?? remote.find((tile) => tile.id === previousId) ?? remote.find((tile) => tile.isVideoEnabled) ?? remote[0];
  if (chosen) return { kind: "person", tile: chosen };
  return { kind: "alone", tile: tiles.find((tile) => tile.isLocal) };
}
