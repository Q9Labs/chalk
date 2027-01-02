# Changelog

## Unreleased

- A command refused for want of permission says why. `refusal` on the failure names the `capability` and whether the `role` lacks it or the `call_policy` refused it. The code and message stay the same.
- A join the call has no room for fails at once with `episode.participant_limit_reached` instead of waiting up to three minutes. `isCallFullError` recognises the same answer to a public arrival.
- The built SDK imports each `effect` module it uses by path instead of loading the library's index, so a React Native app no longer ships all of it. Chalk's own app went from 10.7 MB to 5.1 MB of JavaScript (Android, minified). The exports and types stay the same.

## 6.6.11

- `shownPlace`, `leavePresenter`, `boardDocument`, `pageMiddle` and `scrollToMiddle` hold the rules for following a presented file, so the web and the app follow the presenter the same way (#2288).

## 6.6.10

- A call whose Sync connection goes silent replaces it after 10 to 15 seconds instead of 60. The microphone and camera stay on when sound and picture never stopped (#2279).
- Somebody listening from a hidden tab hears a microphone that opens in the meantime (#2124).
- Muting asks the server for the media list once, not 24 times (#2252).
- Creating an Episode takes an optional `country`, so a Tenant's server can start a class on the nearest media region (#2095).
- `presenting.setView(documentId, { x, y })` tells everyone which part of a zoomed file the presenter looks at, and a Document's `view` carries it. A Sync that does not send views yet leaves `view` out, and `setView` then answers `unavailable`.
- A Tenant has `recording_chat`, `shown` or `hidden`, which says whether class videos show chat messages. It starts as `shown`, and `updateTenant` changes it for recordings that finish afterwards.
- A chat message, reaction or raised hand is no longer refused when Sync restarts at that very moment. One sent in the first quarter of a second after the socket is lost waits until the call is back instead of failing with `connection.invalid_state`, and a message or reaction whose answer the closing socket cut off is sent again under the same ID instead of failing with `chat.payload_invalid`.
- A media connection that is replaced while the browser is still working on it no longer holds up the new one. Before, one unanswered browser call could leave a participant without sound and picture for up to 36 seconds after a rejoin or a media server restart. Closing a connection now ends its unfinished work at once, and the microphone, camera and everyone else's tracks go over to the new connection.
- Muting within a moment of unmuting always parks the microphone again. If the answer to the unmute got lost, the media server kept forwarding the (silent) microphone and the sender kept its track.
- A call whose media connection the browser closed by itself, as Chromium does when the computer sleeps, reconnects at once. Before, it stayed "live" without sound and picture until the person rejoined.
- `@q9labsai/chalk-client/effect` exports `bindConnectionMediaClient`, so the React Native SDK joins its media client to a call exactly as the browser does.
- A web client's API requests name its SDK version in `baggage`, as the phone's do.

## 6.6.9

- Annotation and presenting commands carry Sync's time, and a grant's lifetime counts from when it was asked for, so marks, page turns and joining work on a device whose clock is wrong. A `getAccess` that returns a grant fetched earlier now has that grant's full lifetime counted from the call, so it should ask its backend each time (#2111).
- A still screen share gets 15 seconds before it counts as stalled and never rebuilds the connection while other media arrives. Link quality ignores frozen video from someone else, Sync health times each ping's answer, and `RemoteMedia.quiet` marks a remote track that has received nothing for 3 seconds. `SFUSnapshot.receiveStalls` is removed (#2107).

## 6.6.8

- Screen and Document annotation send an `annotation_failed` telemetry row when a mark or action does not apply. The row names the surface, the command and the reason (Sync's refusal, `delivery_unknown` or `unavailable`), plus the call state and Sync phase. It is sent at most once per reason in 10 seconds and never carries the mark (#2104).

## 6.6.5

- A cold unmute opens the microphone once. Where GTCRN noise suppression is expected the microphone is captured without the browser's suppressor from the start, instead of being captured a second time when the model starts; it gets the browser's suppressor back if the model does not run. The device list refreshes beside a capture instead of in front of it (#2067).

## 6.6.3

- `adoptAnnotation(wrapper, client)` gives a host's own object around a `SpaceClient` the screen and Document annotation of the client it wraps. Annotation follows the client object, so before this a wrapped client passed to `<Chalk client>` showed no drawing tools on shares or presented files (#2063).

## 6.6.2

- `startScreenShare()` with no surface opens the browser's picker on tabs (`displaySurface: "browser"`), since only a tab share shows the marks in the sharer's own call. The person can still pick a window or the whole screen (#2053).

## 6.6.0

- Calls start muted with the camera off, and a permission change never turns a device on (#1996). Blocked call audio resumes on the first tap, click or key (#2001).
- Noise suppression runs GTCRN on `medium` and `high` tier devices (#2017); `DeviceTier` is exported (#2011).
- Cameras send at most 900 kbps on `h` and 350 kbps on `l` (#2005), screen shares at most 1.2 Mbps and 15 fps (#2006), microphones Opus DTX at 28 kbps (#2007).
- A seat that lapsed while the tab was frozen rejoins by itself (#1901). A 2G guest can join (#1983). A stopped screen share's tile goes within about 100 ms (#1986). Weak-link Sync and whiteboard sockets get 15 s for the hello (#2009).
- Telemetry: a refused device says why and is not retried (#1999, #2000), and telemetry carries the SDK version (#2010).
- A second `join()` while a join is in flight or live shares that attempt instead of failing with `invalid_state` or starting another, so a double-mounted call screen joins once.
- A join given up before the call goes live (Leave, `close()`, or its own failure) records `client.join_abandoned` with why, who, the join step and the time since it started, and sends it at once.
- Recovery: stopping a screen share, a failed enable or any other deliberate close of the section that carries the connection's BUNDLE transport no longer replaces a healthy media connection. The section goes inactive and the rest of the call keeps flowing.
- Recovery: a new connection and an in-place ICE restart no longer fail at a fixed 8 s. Each ICE stage reached (checking, then a working pair) gives the path a fresh stall window of 8 s, or three retransmission timeouts of the measured signalling round trip on a slower link, up to 30 s in all, so a 1 to 2.5 s round trip that is still connecting keeps its session.
- The `keepsIdleSession` media capability is gone from the parsed access grant: the Chalk SFU always keeps an unused connection, so the client no longer swaps a connection before its first offer.
- Recovery: when a remote publisher's connection drops before Sync withdraws its publications, a stalled receiver no longer replaces this client's own healthy media connection. The SFU's `track_not_found` answer marks the publication gone at its publisher until Sync withdraws it.

## 6.5.0

- Recovery: a phone or tablet that changes network restarts ICE at once (#1903, #1909); the client keeps recovering until the server lets the seat go (#1948), keeps backing off when Sync closes a socket soon after it went live (#1928), keeps a brief Sync deploy drain out of the call UI (#1890), and opens a fresh media session when a device returns after its session expired (#1870).
- Access: only a join asks the app for access, so Leave stops minting seats (#1828). A call now waits calmly while room for it starts instead of being refused (#1971).
- Devices: the screen stays on during a call (#1865) and an Android browser in desktop mode counts as a phone or tablet (#1867). The camera's full-size layer is capped at 1.5 Mbps (#1970).
- Telemetry: records the device (#1843), failed Sync dials (#1846), every chat send (#1953), and who started a Leave and whether the page was hidden or exiting (#1835). A call's telemetry source closes when its Episode ends (#1929).

## Unreleased

- When the browser blocks call audio until the person interacts, their next tap, click or key anywhere on the page now resumes it, as the toast's button does. The listeners exist only while audio is blocked and are removed when it plays or the call closes.
- `join()` now enters with the microphone and camera off unless you pass `microphone: true` or `camera: true` (#1996). Before, a join that named neither device opened both.
- A refused microphone or camera's `device_failed` event says which kind of refusal message the browser gave (`error_message`, such as `permission_denied_by_system`), what the browser's permission answered right after (`permission_query_state`), and whether the page ran inside another page's frame (`in_iframe`). A join that fails on a permission refusal is no longer marked recoverable, since only the person can undo it.
- A Sync socket that closes within 10 s of going live no longer resets the reconnect backoff, so a crowd of clients that Sync accepts and then closes backs off (500 ms, 1 s, 2 s, up to 5 s) instead of redialing every 250 ms. A socket that stayed live, as before a Sync deploy, still redials after 250 ms. Call-level Sync recovery retries after 250, 500, 1000 and 2000 ms with ±30% jitter instead of 100, 250 and 500 ms in lockstep.
- A participant on Android who asks for desktop sites, or a premium Android tablet whose Chrome does so by default, is now an Android phone or tablet in the device kind, read from the touch screen and the screen size, instead of a Linux computer.
- A failed or closed Sync dial (`sync_connect_failed`, `sync_dial_timeout`, `sync_socket_close`, `connection_failed`) reports the host it dialled (`sync_host`), the socket attempt, whether the browser thought it was online (`online`), and the connection type and effective type from the Network Information API. A browser without that API, such as Firefox or Safari, reports `absent`, so "not exposed" never reads as "not recorded".
- Telemetry batches declare the device the client runs on (`device`, such as `ipad` or `mac`), so the API can tell an iPad on iPadOS Safari, whose User-Agent says Mac, from a Mac. `TelemetryPlatform` takes it as `device`; the web platform detects it from the browser.

## 6.4.0

- The server client can list and read Episodes, list live Episodes across Spaces, read attendance, talk time and Focus, and change an Episode deadline with an idempotency key (#1798).
- `spaces.create` and `spaces.update` cover every public Space setting, including admission and recurrence policies, Focus, media plane, duration limits, linger window, recording and transcription policies, and transcript language. Update sends only supplied fields, explicit `null` values clear nullable settings, and the Space response type exposes the fields the API returns (#1801).
- Webhook endpoint management can read one delivery with its event and attempts, and can send a test delivery (#1798).
- Webhook verification treats `space.updated.data.changed_fields` as an open set (#1799), and every string enum as open, so values added after this SDK's release reach receiver code instead of failing verification. Generated types keep completion for the values this version knows (#1806).
- `participant.focus_changed` can carry `step_away_reason` and `other_tabs_allowed` with the app report. Events stored before those fields shipped still verify (#1800).
- The package declares Apache-2.0 and ships the Chalk NOTICE file (#1808).

## 6.3.2

- Screen share asks Chrome to offer "Share this tab instead" during a tab share (`surfaceSwitching: "include"`), so the presenter moves the share to another tab without stopping it. Chrome keeps the same video track and gives the page no event, so the publication and recording continue unchanged. Window and screen shares do not offer it, and the call's own tab stays hidden from the picker.

## 6.3.1

- A call whose Sync cannot reconnect reads the Episode status once before giving up. A call that ended through its time limit or a host ends as ended (`episodeEnded`) instead of reporting "Connection lost".
- Sync stops redialing when the access callback refuses access for good (`access.invalid`).
- `@q9labsai/chalk-client/node` exports `createNodeSpaceClient`, which composes a `SpaceClient` for a plain Node process such as an agent. The application supplies WebRTC through `NodeWebRTC`; see `docs/node.md`.

## 6.3.0

- A microphone or camera the browser refused is no longer asked for again until the person acts or the browser's permission changes. Before, a join retry or a failed command that ran again asked the browser each time, and every refusal reported a `device_failed` event. Joining, turning a device on and the camera preview count as the person acting.
- `connection.lastError` names the devices a join went ahead without (`devices`) and carries `permissionBlock` when the browser says the operating system refused capture, so an app can show recovery steps for a refusal at join time.
- The server client supports Transcript listing, retrieval, and deletion, including structured documents, plain text, signed download URLs, and on-demand transcription requests.
- Manage webhook endpoints and their revisions and secrets, list deliveries, and request redelivery with the server client.
- Put, get, and cancel Scheduled Episodes with the server client. Participant admission now forwards `admission`, and Space updates forward `metadata` alongside artifact policies.

## 6.1.0

- Let a WebRTC implementation declare that it cannot send camera simulcast; that client publishes one full-size camera stream instead.
- Declare the device on the Sync connection (iPhone, iPad, Android phone, tablet or foldable, Mac, Windows, Linux or Chromebook) and carry each participant's device on `Participant.deviceKind`. Export `detectWebDeviceKind`, `participantDevice` and `deviceHint`. Older servers ignore the declaration and omit the field.
- Negotiate screen annotation with Sync for the active screen publication. The client stops sending annotation commands and withdraws ink when the server disables the feature, without interrupting screen sharing.
- Carry the HTTP status of a media signalling refusal on `connection.lastError.mediaHttpStatus`, so call screens can say the fault is Chalk's instead of the network's. Report each ICE state the media transport reaches, in order, as a `media_state` event, with the network type where the browser reports one.

## 5.2.6

- Reuse microphone and camera senders after short browser capture interruptions, keeping capture disabled until a fresh user enable. Republish after long interruptions before trusting an expired provider track, and detach again if capture is interrupted during reattachment. Report interrupted owned capture as unavailable to other participants through the existing Sync pause command. Include a bounded replacement cause on the first SFU track request after a media connection is replaced.

## 5.2.0

### board-draw-policy

Add a call-wide drawing policy for the board: everyone, only hosts, or picked people.
Hosts set it with `setDrawPolicy` on the whiteboard transport and pick people with the
existing `setDrawPermission`. Sync computes each person's permission and sends it with
the policy over the new `draw_policy_v1` extension, so the summary and
`useWhiteboard().access` now carry `canDraw`, `drawPolicy` and the host's per-person
choices. The React board follows that permission instead of the role capability, and
hosts get a "Who can draw" section with a person picker in the board menu.

The whiteboard client now steps its hello down only when Sync can't decode it (close
1009). A rejected token or a late hello (close 1008) is retried at the same level up to
four times, so a brief token problem no longer hides the drawing policy for the rest of
the connection. On a Sync without the drawing policy, a host's waiting policy change is
refused as `unavailable`, and also reported on the summary, instead of being replayed.

### confirmed-call-entry

Count a person in a call only after they have fully entered it. The built-in
browser and React Native Sync clients ask Sync for entry confirmation on the Sync
URL (`entry_confirmation=1`). When Sync's `welcome` grants it, the client sends
`entered` once Sync is live and media has started, so a failed connection no
longer leaves a ghost participant or an attendance record. Against an older Sync,
the client sends the previous hello and Sync confirms entry at hello as before.

`confirmEntered()` on a custom `createSyncClient` implementation is optional.
Implementing it, and building `V1SyncClient` with `entryConfirmation: true`, adds
the confirmed entry above. Without it, the client never asks for entry
confirmation and Sync confirms the entry at hello, as in 5.0.x. `V1SyncClient`
asks only when it is built with `entryConfirmation: true`.

When entry fails, the client cancels the pending admission through the new
`cancelEpisodeParticipantJoin` endpoint (`POST .../participants/:participant_id/cancel-join`),
and a retry keeps the same person. If Sync reports `entry timeout` because the
pending seat expired before entry, the connection fails as a retryable
`sync_start_failed` instead of rejected access, and the client does not reconnect
the expired seat with the same grant.

The admission contract declares the 409 `participant.not_active` response when
a retried admission names a participant that has already left. The public
`AdmitEpisodeParticipantError` union stays compatible with 5.1.0; this response
uses the existing `HttpClientError` channel, with its code in the response body.
The dashboard reads that code and retries once with a fresh join key.

Sync assigns each entry a participant-local generation and returns it in
`welcome`. The client resumes that generation through the `entry_generation`
WebSocket query, even after refreshing its credential. Confirmation advances
ownership only forward and voids older pending Leaves. Acceptance and completion
both fence a Leave against the confirmed generation, so reattaching the same
seat cannot let the previous mount remove it. Previous Sync ignores this query.
Legacy sockets receive a server generation internally without changing their
welcome frame, and still confirm at hello. Participants created before seat
storage acquire it on their first live hello. When recovery replaces the Sync
client, it confirms the replacement entry before reporting recovery complete.
Completed startup also survives reconnecting from an older Sync to an upgraded
one. Recovery can finish while a previous entry's Leave is pending, and an
uncertain confirmation reply checks that entry's generation before acknowledging it.
A claimed Leave blocks later entry
admission until its provider work settles. An entry admitted before that claim
defers the older provider work until confirmation or its two-minute startup
lease expires, preventing old cleanup from closing the new entry's media.

Rollout: apply the database migrations first, then upgrade Sync, then the API and
this client. This client also works with an older Sync, and published 5.0.x
clients keep hello confirmation with the new Sync.

### follow-view-owner

Converge Follow views on one Episode owner, recover from its canonical snapshot,
and preserve real camera moves during recovery and tab switches. Zoom controls
and keyboard moves now consistently leave Follow and lead the person's view.

Keep all 500 active people's views using internal schema-generated limits in the client and React caches. The client's public bounds, event unions and decoded-frame unions are unchanged. The client now exports `ChalkWhiteboardViewVersions`, which the React SDK uses to order view moves, and whiteboard view events now carry `ownerId`, `ownerSequence` and `originEpoch`, so both releases are minor.

### honest-chat-file-errors

Report chat attachment network and browser access failures without blaming storage.
Keep token acquisition failures separate with a diagnostic stage while preserving
the published error codes and original cause. Preserve recoverable access and
connection failures through SpaceClient, including signed storage uploads. Show
the storage-unavailable message only when a readable 503 response confirms
`chat.storage_unavailable`.

### problem-reporting

Add the problem-report API contract and reusable report dialog, with opt-in diagnostics,
editable delivery failures and bounded Unicode input. Call details and failed or ended
call screens can expose reporting when an integration supplies a delivery callback.
Use `reportUnavailableReason` to show expired access inside an editable report.
Live report drafts survive call termination. Integrations with their own terminal
screens can use `onOpenReportProblem` to keep one app-owned dialog across those screens.
Give `ReportProblemDialog` a `focusScope` containing the current call or terminal screen,
so closing it returns focus to its usable opener, or to a visible current control
when the opener has disappeared. Hidden, inert and disabled targets are skipped.

### recording-auto-render

Expose recording expiry reasons through additive failure fields while preserving the existing export status enum.

Add the Tenant recording_render_mode setting, defaulting to on_demand, with opt-in automatic MP4 rendering.

### recording-transcription-expiry

Recordings now report when their transcription source expires, as
`transcription_preparation.expires_at`. A transcript can be requested only
while `transcription_preparation.status` is `ready` and this time is ahead. It
is never later than `source.expires_at`, and it can be much earlier, because a
Space's transcription source window is often shorter than its video retention. The field is
absent when transcription is disabled or no transcription source exists yet.

### space-activity-read

Add `spaces.listSpaceActivity` (`GET /v1/tenants/{tenant_id}/space-activity`) and
its generated schemas and types. One read returns, for up to 300 Spaces, whether each
is archived, the live Episode with its full participant count and first five Participants, the latest
Episode with its status and start and end times, and up to five Participants who
most recently joined that Episode. It needs `episodes:read`; an unknown or other
Tenant's Space returns `404` for the whole batch. Existing operations are unchanged.

### sync-connect-diagnostics

Report Sync connection failures with the existing `connection.sync_hello_timeout` code without adding values to the public `ErrorCode` union. Add the current attempt's safe diagnostics to client errors, telemetry, and the call failure reference: opening/hello stage, close code and bounded reason, whether the socket opened, and elapsed time. Earlier attempts remain in the diagnostic history. Browsers do not expose DNS, TCP, or TLS progress. Unrecognized peer reasons are redacted. This is a compatible patch for the next client and React releases; released 5.1.0 files are unchanged.

## 5.1.0

- Add shared board views: `ChalkWhiteboardView`, `ChalkWhiteboardViewBounds`, and the whiteboard client's `supportsViews` and `sendView()`, so participants can follow a person's board view or bring everyone to theirs. The board stream also carries a `view` event.
- Export `isChalkAccessGrantError` and the `ChalkAccessGrantErrorCode` type from the server entry point. `ChalkAPIError.code` now includes the known media-token codes, such as `media_token.expired`.
- Admission responses add `decision_state` and an optional `decision_action`, so dashboard hosts see public invite knocks and a call that ends shows without a reload. Hosts can admit simultaneous knocks without reconnecting.
- Public invite reads (`getSpacePublicInvite`, `getSpacePublicInviteArrival`, `listSpacePublicAdmissionRequests`) move from `v1.authenticated.write` (60 per minute) to `v1.authenticated.read` (300 per minute) in the exported `ChalkOperationPolicies`.
- Calling `leave()` no longer closes media the server already ended.
- Recover a call when Sync rejects a state update, such as on a state digest mismatch. The client requests one fresh snapshot, validates it before replacing local state, and resumes; commands sent before or during recovery complete once. If that snapshot is rejected too, it stops reconnecting and fails with the new non-recoverable public code `connection.state_digest_recovery_failed`. Handle it like other terminal connection failures and offer a rejoin.
- Bound each Sync and whiteboard WebSocket opening attempt to 10 seconds by default. The whiteboard, and Sync once the call is live, retry a timed-out attempt through the existing reconnect backoff. During first join the Sync deadline ends with the default 10-second startup wait, so it does not retry a Sync socket that never opens: the join fails when the deadline expires. Late opens from expired attempts are ignored, and a redacted dial-timeout diagnostic is kept after recovery. The transports' existing options allow a longer deadline.
- Capture a fresh microphone when it is turned on after its previous track ended, instead of reusing the ended track.
- Report a chat send that Sync refuses for sending too fast as recoverable `command.rate_limited`, and one it refuses while overloaded as recoverable `collaboration.unavailable`, instead of non-recoverable `chat.payload_invalid`.
- Accept a server-selected media replacement during access refresh, including when the client clock still considers its prior credential valid, so rejoining with an expired media token works. The full participant subject check still runs before the client switches connections.
- Add optional Sync health to connection snapshots without changing the public status union. Brief pong loss degrades without blocking; sustained silence triggers recovery and stable pongs clear it. Reaction acknowledgements time out after five seconds and are not replayed.
- Guard media enabling at the controller boundary for every caller. Off intents are retained until Sync confirms them after reconnect, and media publication runs through revisioned workers so a late capture cannot enable a device after Off.
- Add `media.captureCameraPreview()` to capture an unpublished camera track with the selected device and refresh the inventory after permission is granted. It shares live or pending camera capture; callers release a preview handle.
- Exhausted media confirmations now return recoverable `media.timeout`; unrelated command retries are not classified as media failures.
- Reaction acknowledgement timeouts return recoverable `collaboration.unavailable` without claiming whether the reaction arrived.

- Preserve access, Sync, SFU, and recovery failure codes and recoverability in join rejections, snapshots, and error events.
- Add `connection.sync_hello_timeout` for the Sync startup handshake deadline. Handle it alongside `connection.sync_start_failed` and retain a fallback for future codes.
- Media changes while Sync is not live now return recoverable `connection.invalid_state` with plain connection guidance instead of an internal target error.

## 5.0.0

- BREAKING: remove Episode diagnostics, client telemetry, feedback submission, RealtimeKit, public status, Tenant invitations, audit-log and Users API operations, and the regions catalog.
- BREAKING: replace `createChalkWhiteboardV1FileHttpTransport` with the download-only `createChalkWhiteboardV1FileDownloadTransport`. Remove the retired local file-upload API.
- Recover stalled whiteboard connections with a heartbeat watchdog. Use monotonic ages even when an injected wall clock moves backward. Persisted operation timestamps still use wall time.
- BREAKING: custom whiteboard `clock` objects must provide `monotonicNow()` on the same timeline as their `setTimeout` scheduler. A three-method clock now throws at construction. For real-time timers, add `monotonicNow: () => performance.now()`; for a virtual scheduler, return its elapsed time independently of wall-clock corrections.
- Publish and play shared tab audio separately from microphones, with share-audio state and coupled screen-share lifecycle.

- Add optional screen-capture surface/audio hints and actual selected surface/label metadata.
- Add explicit per-message reactions, versioned live/history state, offline queue support, and the shared 24-emoji set.
