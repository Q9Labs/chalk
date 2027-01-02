# Changelog

## Unreleased

- `Chalk` shows the full-call page as soon as a join is refused because the call is full. The page no longer names a number of people.
- An app that embeds the SDK ships about half the JavaScript: the client SDK no longer pulls in all of the `effect` library. Chalk's own app went from 10.7 MB to 5.1 MB (Android, minified).

## 6.6.11

- A PDF or image presented on the Board shows in the app, with everything written on it. Before, app users saw an empty Board. The page follows the presenter's page turns, zoom and scrolling. Anyone can turn the page, pinch, drag or double-tap to look for themselves, and "Back to" the presenter follows again. Drawing on the file, presenting one and taking one down still need the web app (#2288).
- A tile that left the call view within a fifth of a second of appearing could stay behind the other tiles for the rest of the call. It is now always removed (#2288).

## 6.6.10

- A call whose Sync connection goes silent replaces it after 10 to 15 seconds instead of 60. The microphone and camera stay on when sound and picture never stopped (#2279).
- A media connection that is replaced while it is still being set up no longer leaves the call without sound and picture for up to 36 seconds. The fix comes with the client SDK.
- The phone's media client hears Sync's notices, as the browser's does. When somebody leaves, or turns a microphone or camera on or off, the phone follows at once instead of at its next regular check, up to 15 seconds later. It also asks again for a picture or sound that stopped arriving, and sends its own microphone or camera again when the call has lost it.
- Android 14 and newer share only the entire screen. The prompt no longer lets a person pick a single app, a share that sent no video while another app or the call was in front.

## 6.6.5

- The marks window on a shared screen no longer shows a name beside someone's pen; only a laser pointer shows whose it is (#2090).
- Someone else's reaction now plays the reaction sound, as on the web. Every call sound is rendered by playing it through the web player, so pitch, envelope and level match the web; the join sound is about 5 dB quieter than before, and the sound files are half their old size. The unused Test speaker sound is gone (#2057).

## 6.6.4

- Marks stay by default on a shared screen. The **Kept** button in the drawing tools still switches to **Fade** (#2065).

## 6.6.2

- Keep Sync and the whiteboard connected while the app is in the background during a call. Each switch away from the app no longer shows "Reconnecting" on return, Focus hears that the app went to the background, and a person who stays away for more than two minutes while still listening is no longer removed from the call (#2031).
- Creating and joining a Space, and the whiteboard availability check, now name the host app on their requests, so a failed or abandoned first join can be traced to an app (#2051).

## 6.6.0

- A move to another network (Wi-Fi to cellular, a new interface or address) restarts ICE about 300 ms after it settles, from a new native network path watcher, instead of waiting about 7 s for ICE consent to run out. `watchNetwork` on `createNativeSpaceClient` overrides it.
- The SDK reads the host app's bundle ID or package name and version natively and names them, with the SDK version, on Chalk API requests and the Sync connection, so server logs identify the app behind a bare CFNetwork or okhttp User-Agent. `hostAppId` and `appVersion` override what it reads. Android apps get the `ACCESS_NETWORK_STATE` permission from the SDK's manifest.

## 6.5.0

- Telemetry batches declare the device the app runs on (iPhone, iPad, Mac or the Android form factor), the same kind the app declares to Sync.

## 6.4.0

- The package declares Apache-2.0 and ships the Chalk NOTICE file. There are no API changes (#1808).

## 6.1.0

- Publish an iPhone camera as one stream because RTKWebRTC's iOS encoder factory cannot encode camera simulcast, so remote participants receive the video instead of a permanent avatar.
- Declare the phone, iPad, Android tablet or foldable on the Sync connection, show a device badge on tiles for people on other than a computer, and name each person's device in the People list. Android reads foldable and tablet from a small addition to the call service module.
- Offer screen annotation when Sync enables it. Supported Android full-screen shares can include marks in the shared video. Single-app shares keep marks separate, and the video overlay withdraws ink when capture can no longer be verified.
- Say "Something on our side failed" instead of "Your network may block calls" when Chalk's media signalling refuses a join with a non-retryable 4xx.

## 5.2.0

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

## 5.1.0

- Bound each Sync and whiteboard WebSocket opening attempt to the existing 30-second startup allowance, or to `syncStartupTimeoutMs` when set. `syncStartupTimeoutMs` accepts 1 to 60,000 ms, and each attempt gets at least 10 seconds. The whiteboard retries a timed-out attempt through the existing reconnect backoff, and so does Sync once the call is live, such as after a drop or a return to the foreground. A first join does not retry a Sync socket that never opens: the join fails when its startup wait of `syncStartupTimeoutMs` ends, and a setting below 10 seconds ends the join before the attempt's own 10-second minimum. The client's 10-second default does not apply to React Native.
- Size the call from the enclosing safe-area frame instead of the global window size. Orientation and call-region arrangement now follow the space `Chalk` is given, so a call rendered inside a smaller container, split view or modal lays out for that container rather than the whole screen. Full-screen calls look the same.
- Render registered native WebRTC host components so remote screen shares and camera video no longer disappear when React Native exports the video view as a string.
- Disable reaction sending and media enable controls until Sync is live, and keep recovery notices non-blocking.
- Show plain connection-not-ready and confirmation-timeout media feedback without exposing raw internal exception messages.
- Run the Android module API compatibility check only in the Chalk repository, so an app's `./gradlew check` no longer needs Chalk's test fixtures or the API 30 platform.

## 5.0.1

- Fix the Android 11 crash when joining a call by isolating API 31 audio listeners from React Native module signatures.

## 5.0.0

- Rebuild `Chalk` with a call header, Spotlight and Grid layouts, a dock, People and Chat sheets, and status pages.
- Add `ChalkArrival`, light and dark color schemes, call sounds and haptics, and permission recovery callbacks.
- BREAKING: replace the old layout and theme exports with `ChalkProps`, `ColorScheme`, and `Palette`. Remove the `/appearance` and platform-specific entry points.
- BREAKING: call `onLeave` when the user chooses Home on the post-call page, not immediately after leaving.
- BREAKING: add Expo audio, haptics, clipboard, document picker, file system, and `expo-crypto` peers. Add Reanimated, Worklets, Gesture Handler, and Safe Area Context peers.
- Use the v5 client, whiteboard, and facehash packages.

See the [project changelog](../../../CHANGELOG.md) for the full export removals and migration details.
