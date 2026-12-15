# Changelog

## 6.6.4

- `ChalkPopover` keeps to its own side of the trigger, above or below, and scrolls when it is too tall, instead of moving beside the trigger (#2056).

## 6.6.0

- The Board's menu takes an optional `onAddFile`, its empty-board hint can offer dropping a file, and `storedSurfaceColors` is exported, for a file on the Board (#2012).

## 6.4.0

- The package declares Apache-2.0 and ships the Chalk NOTICE file. There are no API changes (#1808).

## 6.3.1

- A follower's board stays still while the followed person writes. It moves only when the followed pen nears the edge of the follower's view or the followed person pans, and a snapshot of the same scene keeps the followed view. A slow pan in small steps is measured from the last view applied, so it still reaches the follower.

## 6.1.0

- Add to board can save a clean screen frame with editable marks, or one marked image if the video already includes its ink. It requires the Whiteboard files capability.

## 5.2.0

### follow-view-owner

Converge Follow views on one Episode owner, recover from its canonical snapshot,
and preserve real camera moves during recovery and tab switches. Zoom controls
and keyboard moves now consistently leave Follow and lead the person's view.

Keep all 500 active people's views using internal schema-generated limits in the client and React caches. The client's public bounds, event unions and decoded-frame unions are unchanged. The client now exports `ChalkWhiteboardViewVersions`, which the React SDK uses to order view moves, and whiteboard view events now carry `ownerId`, `ownerSequence` and `originEpoch`, so both releases are minor.

## 5.1.0

- Add headless mode for hosts that draw their own board controls: `WhiteboardCanvas` accepts `headless`, `inkColor` and `onEngineReady`, and the React entry exports `WhiteboardEngineHandle` (clear, clear with undo, place math), `CANONICAL_INK`, and `observeEngineHistory` with `EngineHistoryState`.
- Add shared board view events, so collaborators can follow a person's view or bring everyone to theirs.
- Keep Clear and Undo bound to the scene they were taken from. Redo brings back undone text, and small drawings open at 100% zoom at most.

See the [project changelog](../../CHANGELOG.md) for the coordinated v5.1 release.

## 5.0.0

- Export `preloadWhiteboardStylesheet` from the React entry point.
- Keep element order stable across board loads and reconnects.
- Keep the rest of a board syncing when an element exceeds the wire size limit.
- BREAKING: remove the retired local image-upload queue and import path. Remote file downloads remain available.

See the [project changelog](../../CHANGELOG.md) for the coordinated v5 release.
