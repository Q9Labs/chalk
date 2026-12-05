# Screen annotation v1

Plan, not authority. Code, contracts and checks win when they disagree. The first implementation lanes are in the tree; this file keeps the decisions and the work still open.

## Product shape

A person sharing a screen can draw over what others see. Sync owns the annotation layer for the active screen share, the SDK renders it, the Helper gives a desktop sharer a local overlay, and recordings render the same marks from a versioned sidecar. Whiteboard policy decides who may draw, but the annotation layer is not the whiteboard reducer and does not share its document history.

The durable model is small: pen, highlighter, text and stamp marks in frame coordinates; presence ink is disposable. Erase removes a whole mark. Undo and redo apply only to the actor's own commits. Hosts keep the strict moderation mode.

## Already decided

- A layer belongs to one active screen-share lease. A fresh lease gets a fresh layer, and closing the lease closes the layer.
- Clients negotiate annotation support before receiving extension frames. Presence traffic stays out of durable queues.
- Geometry is frame-relative, so scroll does not move ink over the shared content. Renderer-owned stamp art must stay deterministic.
- Desktop positioning identifies the shared window first and only then positions the overlay. Track labels are hints, not identity.
- Browser capture cannot always exclude overlay ink. Mac and Windows exclusion are platform work, not a web assumption.
- The desktop Helper uses a loopback local connection with exact host and origin checks, a remembered first-connection key, and revocation from the dashboard.
- Mobile uses the platform overlay only after explicit consent. iOS does not use private overlay APIs.
- Recordings keep annotation data as a versioned sidecar, separate from whiteboard data. An absent sidecar produces today's export; an invalid one fails loudly.

## Open work

1. Prove capture exclusion on the real macOS ScreenCaptureKit path and the real Android projection before polishing overlay interaction. Windows needs `WDA_EXCLUDEFROMCAPTURE` proof for Helper windows.
2. Finish calibration and capture-nonce binding so a window binding follows minimize, close and visibility loss without drawing on the wrong surface. Cooperating browser tabs should use Chrome Capture Handle where available.
3. Reconcile the helper device routes with the plan: the API has start, poll, lookup, approve, remember and revoke; attachment and exchange semantics still need one final contract.
4. Finish bridge version 2 readiness states and the signed release channels for macOS and Windows.
5. Prove the contract limits end to end as the annotation surface evolves; the schema already owns byte, rate, receipt, moderator and history bounds.
6. Emit the layer open and close events in the layer transaction and finish the bounded command, paint and overlay metrics.
7. Wire the acceptance measurements into UI proof: alignment p95 under 0.5% of mapped width on the fiducial grid, 150 ms p95 viewer-to-viewer latency, 200 ms p95 viewer-to-overlay latency, and multi-party TesterArmy journeys on macOS, Windows and Android rigs.
8. Keep evidence on an Orb for web-visible work and on the native rigs for Helper and mobile work.

## Recording and renderer contract

The annotation sidecar is versioned. The compositor consumes its timeline independently of whiteboard composition, validates the document before rendering, and keeps encryption, retention and artifact authorization on the existing recording path. Renderer and viewer art must use the same pinned assets so viewer pixels and exported video stay within the accepted tolerance.

## Moderation and safety

A host can keep drawing host-only, approve a request for a bounded grant, or revoke it. Drawing never expands a participant's whiteboard capability. Kept ink belongs to the publication it was drawn on: losing that publication loses the authority to mutate its marks. Overlay windows never accept input except while the sharer explicitly toggles input on; Escape and focus loss restore click-through.
