import type { Participant } from "../participant-grid/ParticipantGrid";
import { screenShareItemId } from "../stage/stage-items";

/**
 * What the floating window shows. With nobody else here, the local person alone. A person the local person pinned, on
 * their own. Otherwise everyone else in seats, and, when someone else shares a screen, that screen as soon as it has a
 * frame, with whoever is speaking beside it. The local person's own share is never shown back to them.
 */
export type PopOutScene =
  | { readonly kind: "alone"; readonly self: Participant | undefined }
  | { readonly kind: "pinned"; readonly tile: Participant }
  | { readonly kind: "gallery"; readonly people: readonly Participant[]; readonly share?: PopOutShare };

export interface PopOutShare {
  /** The person sharing; their tile carries the screen track and publication. */
  readonly presenter: Participant;
  /** Who is drawn beside the screen: the remote speaker, then the last remote speaker, then the presenter. */
  readonly speaker: Participant;
}

/**
 * Picks the window's scene. A pin wins, because the person chose it; a pinned screen becomes the share. Then a remote
 * shared screen, because in a lesson it is what everyone is looking at. `lastSpeakerId` is the remote person who spoke
 * last, so the speaker beside a share does not vanish when the room goes quiet.
 */
export function popOutScene(tiles: readonly Participant[], pinnedId: string | null, lastSpeakerId: string | null): PopOutScene {
  const people = tiles.filter((tile) => !tile.isLocal && !tile.isOwnDevice);
  if (people.length === 0) return { kind: "alone", self: tiles.find((tile) => tile.isLocal) };
  const screens = people.filter((tile) => tile.isScreenSharing && (tile.screenShareTrack || tile.screenSharePublicationId));
  // The stage pins a person by their id and a shared screen by its own item id.
  const pinned = pinnedId === null ? undefined : people.find((tile) => tile.id === pinnedId);
  if (pinned) return { kind: "pinned", tile: pinned };
  const presenter = (pinnedId === null ? undefined : screens.find((tile) => screenShareItemId(tile.id) === pinnedId)) ?? screens[0];
  if (!presenter) return { kind: "gallery", people };
  const speaker = people.find((tile) => tile.isActiveSpeaker) ?? people.find((tile) => tile.id === lastSpeakerId) ?? presenter;
  return { kind: "gallery", people, share: { presenter, speaker } };
}
