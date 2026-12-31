# Document annotation v1

Plan, not authority. Code, contracts and checks win when they disagree. This file keeps the decisions behind drawing on presented Documents and the work still open.

## Product shape

Anyone looking at a presented Document can draw on the page they see, in their own colour, when the draw policy lets them. Marks belong to one page, so turning to page 2 shows page 2's marks and turning back finds page 1's again. A late joiner gets the current marks with the page. Clear in the drawing tools removes only the person's own marks; the presenter and hosts moderate the page with Who can draw, Pause and Clear all marks.

The drawing model, tools and toolbar are screen annotation's. A Document page is another kind of layer, not a new reducer: the same pure `Layer` applies commands, the same receipts make retries idempotent, and the same React ink canvas paints it.

## Already decided

- A page layer is keyed by Stage item and page: `(episode, document_id, page)`. Its ID is derived from the Document's presentation start and the page, so every client names the same empty layer before the first mark, and presenting the Document again starts clean.
- Rows exist only for pages someone drew on, and each row remembers the presentation it belongs to. Presenting rewrites its Document rows on every command, so a foreign-key cascade would wipe marks on each page turn; a deferred trigger instead removes a Document's layers at commit once that presentation is gone, so Stop removes the marks and a page turn keeps them.
- Frames are the `document_annotation_*` frames of the screen annotation v1 extension. A client opts in with `document_annotation=1` next to `screen_annotation=1` and `presenting=1`, and Sync offers it in the welcome only when both the screen annotation and Presenting switches are on. Older clients and servers ignore the new query flag and welcome field.
- A connection watches one page at a time with `document_annotation_watch`. Sync answers with that page's state, then changes and live ink, and a null state when the page leaves the Stage or is not rendered yet. Commands name their page, so a command aimed at a page the client just turned away from still lands on the right layer.
- Who may draw follows the whiteboard draw policy and grants, as for screens. The presenter is the page's sharer: they pause and clear the page, and keep drawing when marks are paused. As for screens, only people who manage the whiteboard policy (hosts) see Ask first requests, approve them, and change the policy from the Document. A policy, grant or participant change advances every stored page's fence and settles the requests it answers, as screen annotation does, and notifies Document sockets so access updates without a page turn.
- Several views of one Document can be open (the Stage and an overflow view). Each holds a watch; the most recently opened view decides the page, a page turn in another view keeps that order, and closing a view hands the page back to the one opened before it.
- Presence and fanout run as their own named instances of the screen annotation servers, on the `chalk_document_annotation` channels, so the two surfaces never wake each other's sockets.

## Open work

1. Recordings do not render Documents yet; the recording renderer skips Document Stage items. Once Documents are recorded, their marks should follow through a sidecar timeline like screen annotation's.
2. React Native shows Documents and their marks, but cannot draw on them, present one or take one down yet.
3. Side-strip thumbnails show the page without marks.
