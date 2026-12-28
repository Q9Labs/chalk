# Changelog

## 0.1.5

- Accept `screen_audio` media sources, the sound of a shared tab. Like a microphone, one is never visible.
- Accept `live_moments` assets: writing on presented pages, pointers, and AI agents' cards.

## 0.1.4

- Accept `presented_files` and `presented_page` assets in Recording timelines: which page of a presented file was up at each moment, and the page pictures.

## 0.1.3

- The package declares Apache-2.0 and ships the Chalk NOTICE file. There are no API changes (#1808).

## 0.1.2

- Accept `screen_annotation` assets in Recording timelines. The public asset type and runtime validator both recognize the new kind.

## 0.1.1

- Accept all 24 shared call reactions in Recording timelines, including 👏.
- Publish the updated validator and reaction types instead of reusing the older 0.1.0 artifact.

## 0.1.0

- Publish the shared-only Recording presentation contracts and their schema limits.
- Export timeline validation, deterministic media source IDs, and the presentation cursor and projector.
- Keep this package version independent from the synchronized Chalk v5 packages.
