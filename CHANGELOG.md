# Changelog

## 6.7.0

This minor release lets your server say which country a call's people are in, lets people into a call while the browser still asks for the microphone, and brings sound and picture back on its own in more cases.

Deploy the API before you send `country`. An API from before this release refuses a request that carries it, and nothing else here needs a newer API.

### Server SDK

- `episodes.create` takes an optional `country`, such as `"SA"` or `"GB"`, and Chalk starts the call on the media node nearest those people instead of near your server. Alpha-3 codes, English names, and `"KSA"`, `"UAE"`, `"UK"` and `"USA"` work too. A value Chalk does not recognize never fails the call; it is placed as if you sent none (#2095).

### Connection

- Someone who leaves the browser's microphone and camera prompt open is in the call at once and hears it. What they allow later goes out as a later unmute does, and a blocked microphone leaves them in the call. A join with permission already given still arrives with the microphone on, and waits up to 2 seconds for that. Before, they stayed on "Joining" and heard nothing until they answered (#2126).
- When Sync turns a call's sockets away twice in a row, the SDK asks `getAccess` for fresh access, so someone whose seat is gone gets a new one in about a second instead of dialling for close to a minute. While Sync keeps turning the call away, the waits between those requests grow from 3 to 9 to 27 seconds. A join whose media session is gone also asks for new access once before it fails (#2129, #2142).
- A media connection that is replaced while the browser is still working on it no longer holds up the new one. Before, one unanswered browser call could leave a person without sound and picture for up to 36 seconds after a rejoin or a media server restart (#2183).
- A call whose media connection the browser closed by itself, as Chromium does when the computer sleeps, reconnects at once. Before, it stayed "live" without sound and picture until the person rejoined (#2194).
- Muting within a moment of unmuting always parks the microphone again, also when the answer to the unmute got lost (#2183).
- A person listening from a hidden tab hears a microphone that opens while the tab is hidden. A camera that opens then waits until the tab is shown (#2124).

### UI

- A device without a network says "You're offline" while it joins, instead of "Joining…" (#2197).
- When the Board, a shared file or the drawing layer cannot load, the call stays up and a notice offers **Refresh**. Before, a missing file view or drawing layer took the whole call view down, and the Board's notice asked people to rejoin, which could not help (#2198, #2211).
- On a phone, tapping **Turn sound on** no longer opens the Pin sheet of the tile underneath. "Sound is off" shows only when a person's audio is blocked, not for a silenced chime. The name field before joining is 16 px, below which iOS Safari zooms the page and stays zoomed (#2189).

### Recording

- The Record control says "Starting recording…" until the recording really runs, and only then does everyone get the "Recording started" message. An automatic recording that waits for the first microphone, camera or screen says so (#2147).
- The recordings panel says "Nothing recorded" for a call in which nobody turned on a microphone, camera or screen, and for one that ended before its recording could start. Before, it said the recording had failed (#2120, #2147).

### React Native

- The phone's media client hears Sync's notices, as the browser's does. When somebody leaves, or turns a microphone or camera on or off, the phone follows at once instead of up to 15 seconds later (#2187).
- Android 14 and newer share only the entire screen. The prompt no longer offers a single app, a share that sent no video while another app or the call was in front (#2192).

## 6.6.9

This patch release lets a device whose clock is wrong draw, present and join, and keeps calls steady while a shared screen sits still.

### Connection

- On a device whose clock is wrong, marks, page turns and joining work. Before, a clock more than 30 seconds fast or 5 minutes slow had every mark and page turn refused, and one more than 5 minutes fast could not join. Annotation and presenting commands now carry Sync's time, and a grant's lifetime counts from when it was asked for, so any clock offset cancels out. A public invite's first grant that waited over 30 seconds for the join is renewed before use. A host app whose `getAccess` returns a grant it fetched earlier now has that grant's full lifetime counted from the call, so it should ask its backend for a fresh grant each time (#2111).
- A shared screen that sits still no longer makes viewers pull it again or rebuild their call. A still share gets 15 seconds, by which time the SFU reports a quiet source, and a silent share never rebuilds the connection while other media arrives (#2107).
- "Weak connection" no longer counts frozen video from someone else; loss, round trip and Sync still count. Sync health times how long each ping waits for its answer, so a background tab, whose timers run once a second, no longer looks unhealthy (#2107).
- "X is reconnecting…" shows on a tile and in the people list only when Sync lost the person and no packets arrive from them. `RemoteMedia` takes an optional `quiet` for a remote track that has received nothing for 3 seconds. The media snapshot no longer carries `receiveStalls`, which nothing read (#2107).

## 6.6.8

This patch release clears a failed mark's error once drawing works again, and records why a mark was refused.

### Screen share

- "The mark could not be applied." goes away when a later mark is accepted, on a shared screen or a file. Before, one failed mark, such as one lost in a short reconnect, left the message up until undo, redo, clear or a page turn, while every later mark went through, so people believed they could not draw (#2104).
- When an annotation mark or action does not apply, the SDK sends an `annotation_failed` telemetry row with the surface, the command and the reason (Sync's refusal, a delivery Sync never confirmed, or no annotation connection), plus the call state and Sync phase. It sends at most one row per reason in 10 seconds, and never the mark itself. `diagnose` reports it as an `annotation_failed` finding, so a refused mark can be traced to a full page, drawing too fast, a page that changed under the mark, or a dropped connection (#2104).

## 6.6.7

This patch release renews call access on time when the device clock is wrong.

### Connection

- Call access is renewed on time when the device clock is slow or is changed during a call. Before, a clock a few minutes slow made the SDK keep access the server had already expired, so screen share, audio and Sync were refused and the call dropped and reconnected every few minutes. The SDK now times access from the grant's own lifetime with a clock that only moves forward (`performance.now()` on web, Node and React Native); `ConnectionClock` takes an optional `monotonic()` for this (#2097).

## 6.6.6

This patch release names other people's pens on a shared file while they hover or write, as cursors are on the Board.

### Screen share

- On a file shown on the Stage, other people's pens show their first name while they hover or write, so the presenter can see who is writing where. The name goes about a second after they stop, never stays on a finished mark, and your own pen shows none. A shared screen still names only a laser pointer. `paintAnnotation` in `@q9labsai/chalk-screen-annotation` takes `namePens` for this (#2094).

## 6.6.5

This patch release keeps names off marks on a shared screen, exports the pre-join step, opens the microphone once on a cold unmute, and brings the web call sounds to mobile.

### Screen share

- Marks on a shared screen or a file no longer carry their author's name, on the web, in React Native and in the marks window. A page of handwriting had a name on every stroke, which covered the work now that marks stay. A pen shows no name while it draws; only a laser pointer shows whose it is. `nameMarksExcept` in `@q9labsai/chalk-screen-annotation` and `viewerId` on `ScreenAnnotationLayer` are deprecated and ignored (#2090).

### UI

- `<PreJoin />` exports chalkmeet.com's camera and microphone check for any app, with `<PreJoinStep />` for pages that run the join themselves. Apps that never import either download none of it (#2083).
- React Native plays the web call sounds, including the reaction sound, and in Chromium a call sound note that follows another no longer starts at 440 Hz (#2057).

### Media

- A cold unmute opens the microphone once instead of twice where GTCRN noise suppression is expected, and the device list refreshes beside the capture instead of in front of it (#2067).

## 6.6.4

This patch release makes the Text tool work on a shared screen, keeps marks on a shared screen by default, and tidies the call menu.

### Screen share

- The Text tool on a shared screen takes typing again. Its box sat in the ink layer, which lets clicks through to the share, so a click into the box or on **Add text** reached the layer and took the cursor out of the box. The box now opens beside the click, keeps its own clicks and focus, and has proper Cancel and Add text buttons (#2065).
- Marks stay by default on a shared screen, on the web and in React Native, as they already did on the Board and on files. **Marks fade** in More (**Kept**/**Fade** on mobile) still turns fading on (#2065).

### UI

- **Allow other tabs** in the call menu shows the allowance a host opens and counts it down, even for an owner, and its duration buttons are compact pills. The **Session ID** is its own copy row, and the call menu stays below its button and scrolls instead of jumping beside it when Connection opens on a short window (#2056).

## 6.6.3

This patch release keeps screen-share drawing working for apps that wrap the call client, and floats the call in a small window when someone switches tabs.

### Screen share

- `adoptAnnotation(wrapper, client)` in the client SDK gives a host's own object around a `SpaceClient` the screen and Document annotation of the client it wraps. Annotation follows the client object, so a wrapped client passed to `<Chalk client>` showed no drawing tools on shares or presented files (#2063).

### UI

- In Chrome and Edge, a live call floats in a small window when the person switches tabs and tucks back in when they return. A header button pops it out by hand, and "Pop out when I switch tabs" in the call menu turns the automatic pop-out off. Browsers that cannot float a page show no button (#2061).

## 6.6.2

This patch release lets the person sharing a browser tab draw on it, shows them when someone marks up a window or screen share, and keeps a React Native call connected in the background.

### Screen share

- On a browser tab share the sharer can draw too, with the same tools as viewers in their share header. While someone draws on a window or screen share, the sharer's header says who and offers **See marks**, which opens the marks window (or Chalk Helper on a whole screen); with neither available it says to share a tab. The Share button and `startScreenShare()` with no surface open the browser's picker on tabs, since only a tab share shows the marks in the sharer's own call; the person can still pick a window or the whole screen (#2053).

### React Native

- Sync and the whiteboard stay connected while the app is in the background during a call, so returning no longer shows "Reconnecting", and a person away for more than two minutes while still listening is no longer removed (#2031).
- Creating and joining a Space, and the whiteboard availability check, name the host app on their requests (#2051).

## 6.6.1

This patch release keeps a blocked microphone or camera card on screen until the device is allowed.

### UI

- A blocked microphone or camera card stays up while the device is blocked. On a computer it has no Close, never takes focus from the chat box, and isn't dismissed by typing, Escape or a click elsewhere; it goes once the browser or system allows the device. One card shows at a time: when a join refuses both, the microphone's goes in front and the camera keeps its "!", and a device's button brings its card forward. The card steps aside while a dock menu is open. A busy or missing device and a declined screen share close as before, and on a phone the sheet can still be closed (#2049).

## 6.6.0

This minor release puts a presented file on the Board, starts every call muted with the camera off, sends less from cameras, screen shares and silent microphones, runs neural noise suppression on capable devices, and keeps a healthy media connection through more kinds of trouble.

### Client SDK

- Calls start muted with the camera off: `join()` and the media controller leave both devices off unless the caller passes `microphone: true` or `camera: true`, and a permission granted while a device is blocked no longer turns it on (#1996).
- The Noise suppression switch runs GTCRN in an AudioWorklet on `medium` and `high` tier devices, with the browser's own suppressor as the fallback (#2017). `DeviceTier` (`low`, `medium`, `high`) is exported as one capability signal for noise suppression, camera and later effects (#2011).
- Cameras send at most 900 kbps on the `h` layer and 350 kbps on `l` (#2005), a screen share at most 1.2 Mbps and 15 fps (#2006), and microphones ask for Opus DTX and a 28 kbps voice (#2007).
- Blocked call audio resumes on the person's first tap, click or key anywhere on the page (#2001).
- A tab frozen long enough for its seat to lapse rejoins by itself when the API says the seat lapsed (#1901). A second `join()` while one is in flight or live shares that attempt, so a double-mounted call screen joins once (#2042).
- Recovery: a healthy media connection survives a deliberate close of the section that carries its transport (#2044) and a stalled publication whose publisher is gone (#2030); ICE gets a fresh stall window at each stage it reaches, up to 30 s on a slow link (#2044); a 2G guest can join, with remote video held until its own tracks publish and 20 s for each signalling request (#1983); a stopped screen share's tile goes within about 100 ms of the SFU close (#1986); Sync and whiteboard sockets on weak links get 15 s for the hello, and a whiteboard refused for permission is not reopened (#2009). The `keepsIdleSession` media capability is gone from the parsed access grant (#2044).

### Telemetry

- A refused microphone or camera says why, as closed labels for the browser's message and the permission query state, and the SDK stops retrying a refusal (#1999, #2000). Client telemetry carries the SDK version (#2010). A join given up before the call goes live records `client.join_abandoned` (#2042).

### UI

- A presented file goes on the Board: the Share menu no longer offers "Present a file", the Board's tool island has an **Add a file** tool, and the file's pages sit on the board with the drawing tools (#2012).
- `<Chalk>` `defaults` and `usePreJoinDevices` default both devices to off (#1996).
- A blocked microphone or camera card that opened at join no longer reopens every second, so it stays closed once closed and no longer takes focus from the chat box (#2047).

### React Native

- The SDK names the host app's bundle ID or package name and version on Chalk API requests and the Sync connection, and restarts ICE about 300 ms after a move to another network (#2042).

## 6.5.0

This minor release makes calls recover on their own in more situations (phones changing networks, a brief Sync deploy, a held seat, a lapsed session), keeps phones and tablets awake during a call, caps the camera's full-size layer, and teaches the SDK to wait calmly while room for a call starts.

### Client SDK

- A phone or tablet that moves to another network restarts ICE at once instead of waiting for the old path to time out (#1903, #1909).
- A client keeps recovering until the server lets its seat go, so nobody needs Rejoin while the seat is held (#1948), keeps backing off when Sync closes a socket soon after it went live (#1928), and keeps a brief Sync deploy drain out of the call UI while media keeps flowing (#1890).
- A phone or tablet that returns after its media session expired opens a fresh session (#1870). Only a join asks the app for access, so Leave no longer mints seats (#1828).
- The screen stays on during a call so tablets and phones do not sleep out of it (#1865). An Android browser in desktop mode is recognised as a phone or tablet (#1867).
- The camera's full-size layer is capped at 1.5 Mbps (#1970), and shared-screen text stays sharp on constrained links (#1824).
- A call waits calmly while room for it starts instead of being refused. Apps can read the wait state from the access result (#1971).

### Telemetry

- Clients record the device they run on (#1843), where a failed Sync dial went and what the network looked like (#1846), every chat send (#1953), and who started a Leave and whether the page was hidden or exiting (#1835). A call's telemetry source closes when its Episode ends (#1929).

### UI

- Blocked classroom audio is restored after a user gesture (#1643). Presented Documents can be drawn on (#1818), and Focus is on for new Spaces (#1817).

## 6.4.0

This minor release expands the server client across Spaces, Episodes and webhook endpoints, makes webhook receivers tolerant of values added after their SDK release, carries Focus facts in participant webhooks, and moves the public packages to Apache-2.0.

### Server SDK

- `createChalkServerClient` can list and read Episodes, list live Episodes across Spaces, read attendance, talk time and Focus, and change an Episode deadline with an idempotency key (#1798).
- `spaces.create` and `spaces.update` cover every public Space setting, including admission and recurrence policies, Focus, media plane, duration limits, linger window, recording and transcription policies, and transcript language. Update sends only supplied fields, explicit `null` values clear nullable settings, and the Space response type exposes the fields the API returns (#1801).
- Webhook endpoint management can read one delivery with its event and attempts, and can send a test delivery (#1798).

### Webhooks

- The webhook verifier accepts string enum values added after this SDK's release, so a future leave reason, app state, step-away reason or `space.updated` field name reaches receiver code instead of failing verification. The generated types keep completion for the values this version knows (#1806).
- `participant.focus_changed` can carry `step_away_reason` and `other_tabs_allowed` with the app report. Events stored before those fields shipped still verify (#1800).
- A Space update that changes only Recording or Transcription policy commits without `space.updated`, and a mixed update leaves those two names out of `changed_fields` until receivers running open-enum SDKs have had time to replace 6.3.2 and older (#1799, #1806).

### License

- The public packages declare Apache-2.0 and ship the Chalk NOTICE file. `@q9labsai/recording-presentation` advances independently to 0.1.3 so its published artifact carries the same license and notice (#1808).

## 6.3.2

This patch release lets Chrome move a tab share to another tab without stopping it.

### Screen share

- While a tab is shared in Chrome, the browser offers "Share this tab instead", so the presenter moves the share to another tab without stopping it. The same video track carries on, so viewers and recording continue. Window and screen shares, and the call's own tab, are unchanged. Marks on the share stay where they are after the switch, as they do when the shared tab scrolls or navigates (#1796).

## 6.3.1

This patch release ends a call that finished while Sync was reconnecting as ended instead of "Connection lost", keeps a followed board still while the followed person writes, and adds a Node platform so an agent process can join a call.

### Fixes

- A call whose Sync cannot reconnect reads the Episode status once before giving up, so a call that ended through its time limit or a host shows the ended screen instead of "Connection lost". Sync stops redialing when access is refused for good (`access.invalid`) (#1791).
- A follower's board no longer moves under every stroke. It moves only when the followed pen nears the edge or the followed person pans, a snapshot of the same scene keeps the followed view, and a slow pan in small steps still reaches the follower (#1791).

### Node platform

- `@q9labsai/chalk-client/node` lets a plain Node process join a Space through the ordinary `SpaceClient` with `createNodeSpaceClient`. The application supplies the WebRTC implementation; the package bundles no native WebRTC dependency (#1789).

## 6.3.0

This minor release adds Focus, AI participant markers and the lobby roster, a redesigned presenter and annotation surface, and server SDK coverage for transcripts, webhook endpoints and Scheduled Episodes, plus fixes for joins that lost remote media, `endEpisode` and refused devices.

### Focus

- Focus is a Space setting, off by default. When a host turns it on, participants who may view it see when someone has left the call window, with tile chips, People panel grouping, a step-away control and host allowance windows. The `focus.view`, `focus.manage` and `focus.exempt` capabilities control who sees, manages and is left out. `@q9labsai/chalk-react` adds `useFocus`, the client adds `focusChanged` and the `space.focus.*` settings, and `@q9labsai/chalk-react-native` reports its AppState. Older clients negotiate nothing and receive no Focus fields. Apply the `focus_v1` and `focus_command_receipts` migrations before deploying the API and Sync (#1632).
- Webhooks gain `participant.focus_changed`, sent after a state holds for ten seconds, and `focus.completed`, sent when an Episode ends. `GET .../episodes/{episode_id}/focus` returns the Episode's Focus artifact (#1632).

### AI participants

- Only a service principal or a Tenant API key can admit a participant with `identity_kind: "agent"`. Calls mark AI participants with a sparkle after the name (#1629).
- The lobby shows who is already in the call before a visitor joins, on web and in React Native. The roster carries only display names and identity kinds (#1638).

### Presenting and annotation

- Hosts can present Office, OpenDocument and plain-text files on the Stage. This stays behind the Office capability flag (#1774).
- Presenter controls are one header over the page, Present a file lives in the Share menu, and dropping a file shows upload progress and a placeholder. `storeUpload` takes an optional `onProgress` (#1766).
- Screen annotation has one drawing bar and a Who can draw control with Everyone, Ask first and Only hosts, and Chalk Helper pairing is one step under the share header (#1777, #1778).

### Server SDK

- `createChalkServerClient` covers Transcript listing, retrieval, deletion and on-demand requests, webhook endpoints with revisions, secrets and deliveries, Scheduled Episodes, and tenant handovers. Participant admission forwards `admission` and Space updates forward `metadata` (#1627, #1635).

### Fixes

- A join that holds no grant asks the app for a media connection of its own, so a page restored from the back-forward cache no longer leaves every remote track failing with `duplicate_track` (#1773).
- `endEpisode` resolves when the end stops Sync before the acknowledgement arrives, instead of rejecting with `client_stopped` (#1763).
- A microphone or camera the browser refused is no longer requested again until the person acts or the permission changes, and the device-access card shows recovery steps for iPhone Safari, Chrome on iPhone, Android Chrome, macOS and Windows (#1782).

## 6.2.0

This minor release adds Stage file presenting, chat file drop and paste, and iPhone and iPad screen sharing, plus fixes for iPhone cameras, the mobile board and restrictive networks.

### Calls and media

- `@q9labsai/chalk-client` publishes iPhone cameras as a single stream instead of two simulcast encodings. The iOS WebRTC build bundled by `@cloudflare/react-native-webrtc` could negotiate simulcast without producing video, so web kept showing the iPhone guest's avatar while their camera was on (#1630).
- The client accepts ICE-TCP candidates on port 443, so guests on networks that block UDP and every TCP port except 443 can reach the Chalk SFU. TCP 50000 keeps working for existing clients (#1634).
- The SFU names the reason when it refuses a malformed request, and the SDK reports media failures with structured fields and a success count, so a listen-only join failure is diagnosable from telemetry (#1593).

### Screen sharing

- iPhone and iPad can share their screen. `@q9labsai/chalk-react-native` shows Share screen in the More sheet on iOS as it does on Android, opens the system broadcast picker with the app's broadcast extension, and publishes once the broadcast starts. A dismissed picker fails like a declined Android or browser picker. Apps need a ReplayKit broadcast upload extension that posts the Darwin notification `<extension bundle id>.started` from `broadcastStarted`, and must set `RTCScreenSharingExtension` and `RTCAppGroupIdentifier` in Info.plist. Without those keys, or on a simulator, the row stays hidden (#1617).
- iOS sharers can open picture-in-picture to see viewer marks and named cursors over a small copy of the shared frame while they use another app (#1605).
- `@q9labsai/chalk-react-native` restores the screen-share tile after the board closes; the annotation WebView now loads with its renderer directory as the read root (#1633).
- Chalk Helper is offered to screen sharers before anyone draws, and pairing requires native Allow and a fresh confirmation code for every attempt (#1603, #1604).

### Board

- Non-host participants who can draw open the board for everyone on mobile, as on web. The draw-permission predicate is shared in `@q9labsai/chalk-client` so web and React Native agree (#1631).

### Chat and presenting

- Dragging files over a call no longer navigates the browser away. `@q9labsai/chalk-react` handles file drags at the call surface and stages dropped or pasted files through the same validation and upload path as the paperclip; with chat closed, a drop opens chat (#1647, #1759).
- Chat shows file sizes over 1 MB in MB (#1759).
- Hosts can present PDFs and images up to 25 MiB on the Stage. Pages render through the document renderer and follow the presenter's page turns. The control appears only when the API reports presenting as available (#1648, #1649).

### Scheduled Episodes

- The API adds `putScheduledEpisode`, `getScheduledEpisode` and `cancelScheduledEpisode` under `/v1/tenants/{tenant_id}/spaces/{space_id}/scheduled-episodes/{scheduled_episode_id}`, so a scheduler can record when an Episode is expected and who is expected. A Scheduled Episode never starts or ends an Episode and grants no access. Apply the `scheduled_episodes` migration before deploying the API. The generated clients gain the three operations and no new scope.

## 6.1.0

### Screen annotation

- `@q9labsai/chalk-client` negotiates annotation with Sync for the active screen share. Turning annotation off during a call withdraws ink and disables drawing without interrupting the share.
- `@q9labsai/chalk-react` and `@q9labsai/chalk-react-native` let viewers draw temporary ink or keep marks. Web sharers can manage marks in Picture-in-Picture or pair Chalk Helper. Supported Android full-screen shares can include ink directly in the video; single-app shares keep ink separate.
- The new `@q9labsai/chalk-screen-annotation` package provides shared frame geometry and rendering. `@q9labsai/chalk-whiteboard` can save a screen frame with editable marks, or save a single marked image when the source video already contains the ink. Add to board requires the separate Whiteboard files capability.
- Recording exports include kept marks once. Deploy the compatible recording renderer before API and Sync writers or before enabling Android burn-in. Annotation is off by default in production. The [operator runbook](docs/operators/incident.md#turn-off-screen-annotation) explains how to turn it off live without stopping screen sharing or affecting saved recordings.
- `@q9labsai/recording-presentation` advances independently to 0.1.2 so the published validator accepts screen annotation assets in Recording timelines.

## 6.0.0

This is a major release because it removes public API: Chalk SFU is the only media provider, and the call surface drops several exports. Deploy the API and Sync before apps that use these SDKs, because the SDKs rely on the new server contracts named below.

### Breaking changes

- `@q9labsai/chalk-client`: the provider-neutral `SFU*` exports replace `CloudflareSFU*` (#1530).
- `@q9labsai/chalk-react`: `CallReady` and `CallReadyProps` are no longer exported, `CommandErrorAlert` is no longer exported from `@q9labsai/chalk-react/preview`, and `ControlBar` no longer takes `shareUrl`, `callLinkOpen`, `onCallLinkToggle` or `onCopyError`, so a standalone `ControlBar` has no Copy call link button. Pass `callLinkOpen` and `onCallLinkToggle` to `SpaceHeader` or `SpaceView` instead. `CancelCircleIcon` and `Clock01Icon` are no longer exported from `@q9labsai/chalk-react/utils`; nothing in the SDK used them. `noteOwnMicrophoneChange` is gone from `useCallEventToasts`.
- `@q9labsai/chalk-ui`: the shared stylesheet no longer ships 28 animation utility classes and 29 keyframes that no Chalk screen uses. An app that styled its own markup with one of those classes should copy the rule it needs.

### Platform and API

- A Recording that ends in a terminal failure now reports `status: "failed"` with a `failure_code` instead of staying `pending`. A capture that committed no media (none, or only gaps) fails as `capture_empty` instead of reading as a ready Recording, and a failed render keeps the stage it failed in (`render_<stage>_failed`). A retry puts the Recording back to `pending`. A Transcript that never had an audio source says so instead of "No speech was transcribed." The recorder workers now export logs, traces and metrics, join the Episode's journey and trace, and record lease-expiry attempts in `recording_job_attempt_failures`. See `docs/observability.md`.
- Add `getEpisodeTalkTime` (`GET /v1/tenants/{tenant_id}/spaces/{space_id}/episodes/{episode_id}/talk-time`, `episodes:read`) and the `talk_time` view of the MCP `inspect_episodes` tool: who spoke in an ended Episode and for how long, measured from its complete transcripts, with overlap, silence and a bucketed timeline. The dashboard's past-session page shows it as a Talk time section.
- Show guests when someone else's connection is weak or very poor. Sync negotiates a new `connection_quality=1` query: the SDK sends its own rating (`connection_quality_set`) and Sync adds an optional `connection_quality` to that participant's presence item. Older SDKs and older Sync ignore it. Deploy Sync before releasing the SDK.
- Retire Cloudflare SFU and RealtimeKit. New Episodes use Chalk SFU; clients must advertise `chalk_sfu` to join. Space media-plane fields still exist, but writes requesting a retired provider return `400 space.invalid_media_plane`. Existing Space settings move to Chalk SFU without changing past Episodes or Recordings. The SDK’s provider-neutral `SFU*` exports replace `CloudflareSFU*`.
- Listing Spaces takes `order=created|active`: `created` is newest first as before, and `active` puts the most recently used first. Any other order fails with the new `SpaceInvalidOrderError` (`space.invalid_order`). A cursor only continues the order it came from, so a cursor from one order sent with the other is refused with `pagination.invalid_cursor`.
- The API must accept these SDK reports before the SDK is released: the chat upload failure cause (`chat_upload_failed` with the `upload_failed` trigger), the `receivers_closed` and `access_retry` failure events, and client telemetry wire version 2.

### Client SDK (`@q9labsai/chalk-client`)

- The client owns the public Space session. `createPublicSpaceSession` and `resumePublicSpaceSession` (from `@q9labsai/chalk-client/invites`) hold the first access grant, trade the media token for a fresh grant when the client asks, and give the arrival back once, and a leave for an arrival the server already dropped counts as left. `entranceStep`, `arrivalRetryDelayMs`, `isTerminalArrivalError` and `arriveRetryingEndingEpisode` carry the entrance rules, `parseSpaceInviteLink`, `parseChalkInviteLink` and `buildSpaceInviteLink` read and write invite links for any host list (`INVITE_HOSTS` is the default), and `apiUrls`, `DEFAULT_API_BASE_URL`, `MEDIA_PROVIDERS` and `MEDIA_PROVIDERS_HEADER` come from `@q9labsai/chalk-client/effect`. `SpaceClient.close()` leaves the call, logs a failed leave and frees the client.
- `SpaceClient` emits a `callEvent` for what a call UI announces (someone joined, left, raised a hand or stopped sharing, a new host, a host mute, a media request, recording changes and a device switch), and the client knows when a person turned their own microphone off. `nextHandOrder` moves to the client, and the store tells a changed slice from an equal one by content.
- The client media state carries `link` (`tier` and `reason`), computed from the 10 second call-stats windows, and `callStats`, the recent call-stats windows, so apps can draw their own charts. `ParticipantPresence` has a new `connectionQuality` (`good`, `weak` or `poor`) that Sync shares between participants when the client asks for it with `connection_quality=1`.
- `participants.admissionPolicy` holds the call's "Who can join" value, and `client.participants.setAdmissionPolicy("open" | "knock")` lets a Participant with `manageAdmission` change it during the call. It sets the live call's policy only: people who arrive through a public invite are still admitted by the Space's own admission policy. While Sync recovers, other people's tiles keep their picture and microphone state as long as the SFU still delivers their tracks.
- Add `preconnect({ baseUrl, syncUrl })` for a lobby or pre-join screen: the browser opens its connection to the API and the Sync upgrade runs, and the first Sync client built for that Sync URL adopts the open socket, so `join()` no longer waits for the upgrade. It asks for no grant, holds no seat, sends no frame and starts no media, and does nothing outside a browser page. `keepWarmMs` (0 to 16000, default 0) replaces each socket Sync closes after 5 s while the window lasts, and `releasePreconnect()` closes it. Pass `syncDirectUrl` to `preconnect` when the client is built with it, so the warm socket opens at the direct URL.
- An app can pass `syncDirectUrl` so the Sync socket tries a direct URL first and falls back to the regular Sync URL when the direct attempt fails or takes longer than 2.5 seconds, then skips the direct URL for 10 minutes. A grant's `directSignalingUrl` is used for SFU signalling and Sync, with the Tunnel as the fallback, and each use records a `transport_path` diagnostic; `SpaceClientPlatform.directPath: "off"` keeps both on the Tunnel.
- On the Chalk SFU, a joining client pulls the other participants' audio in its first `tracks` request when the SFU advertises `pullPublished`, a receiver that learns of a new remote publication from a Sync media item pulls it right away, and a guest who joins a call with video gets the first screen of video (up to four videos) with the audio in the same first pull. Participants who join a quiet Episode with their microphone and camera off connect to the Chalk SFU immediately. The media client asks the browser to pre-gather ICE candidates.
- Fix lost media on the Chalk SFU: a guest no longer loses the whole media connection for about ten seconds the first time they mute or publish after someone else muted, and keeps hearing another guest who mutes and unmutes more than once. The SDK no longer stops a remote receiver when a publication is withdrawn; it parks the receiver `inactive`, keeps the BUNDLE transport and turns the receiver back on when the SFU reuses its mid.
- A muted microphone or camera frees its capture 30 seconds after the mute, and Leave frees every local track. Platform adapters now supply `mediaDevices.releaseTrack(track)`. A media pause during Sync recovery no longer starts that timer for a source with no live capture.
- A call that reaches its time limit reports end reason `time_limit`, and a guest whose access refresh finds the Episode no longer active ends on the ended screen instead of "Reconnecting". `episodes.end()` on an Episode that is already ending or ended now succeeds, with `external_operation` optional in `EpisodeEnd`.
- A failed chat file upload keeps its cause on the error as `uploadFailure` (`initiate_failed`, `storage_unreachable`, `storage_rejected` or `finalize_failed`). `Recording` has `failure_code`, set when `status` is `failed`.
- Failure reports include `receivers_closed` and `access_retry` events. Client telemetry leaves as wire version 2: every record has a `seq` and an `event_id`, every batch a `batch_id`, and one batch per source is in flight. P0 records are kept first when the queue is full, what the client gives up is named in a `telemetry_dropped` record, and on the web a `sessionStorage` journal keeps unsettled P0 records across a reload.
- Add browser camera backgrounds (None, Blur and six presets) in camera settings. Configure self-hosted MediaPipe assets before creating a browser client. Unsupported browsers hide the picker.
- Leave on React Native no longer logs "Could not get transceiver" as an uncaught rejection, and stopping a screen share no longer fails with "Couldn't stop screen sharing" when it is the only thing you publish or the media node already dropped the session.

### React SDK (`@q9labsai/chalk-react`)

- The call tells a person when their own connection is weak and shows guests the same: a header chip names the level and the cause, a "very poor" level offers "Turn off video", and tiles show signal bars. When the link drops, the call stays on screen with its last picture dimmed and one calm card with a timer, a "Back in the call" confirmation, and, when recovery runs out, Rejoin, Leave and Report a problem. This replaces the reconnecting overlay, the offline card and the "Connection is slow" pill.
- The call invite lives in the call menu: a host who is alone at call start sees the menu open with the QR code expanded, and it has a "Copy invite link" row, a QR row, "Who can join" and Mute everyone rows (fed by the new optional `hostControls` prop of `SpaceHeader`), and charts of the last minute of latency, packet loss and bandwidth. `Chalk` takes `callLinkOpen`: leave it unset for the default, or pass `false` when your app has already shown the host the call link. "Report a problem" is a top-level menu item unless the server says reports are off. `reportDiagnostics` (from `@q9labsai/chalk-react`) and `formatFailureReference` (from `@q9labsai/chalk-client`) build the report lines, and `CallLimbo` takes a `secondaryAction`.
- On phones, the microphone and camera pickers, the reactions tray, the call menu and More are bottom sheets you can drag down to close. Press and hold the microphone or camera button to open its picker. Sheet rows are 48 px high and the bottom padding follows the safe area, so pages that host the call should add `viewport-fit=cover` to their viewport meta.
- Call surface polish: the dock and header stay visible while the pointer rests on them, the people panel lists only people, a side column of shared content keeps people in view, and a phone's tile More menu opens as a sheet. New `ChalkCheckbox` export from `@q9labsai/chalk-react/components`, `ChalkCopyButton` forwards its ref and props, toasts and the header's notice button merge repeats, and the stack shows at most three. The call theme uses the shared danger reds so white text on Leave, Remove and Clear board holds 4.5:1. Several call messages read differently, including the refused-knock and can't-enter screens.
- The guest lobby and the knock card draw their icons with the call's. `MediaGlyph` takes a `size` prop, and `MediaGlyph`, `ShellIcon` and `ShellStyles` are exported from `@q9labsai/chalk-react/utils`. Browser camera backgrounds appear in camera settings.

### React Native SDK (`@q9labsai/chalk-react-native`)

- Android screen sharing works for a single app. The projection service starts before the screen is published, screen consent survives a short reconnect, an ended capture is rejected after a reconnect, and call timers keep running during an app-only share (#1562, #1566). The package ships the Android projection service and module.
- Muting the microphone on Android no longer shows "Couldn’t mute your microphone" with a "Reconnecting…" banner: the native media client now passes the mute path to the call controller, so a mute closes over the kept transport. A failed mute or camera-off logs its cause chain.
- An app can pass `syncDirectUrl`; a muted microphone or camera frees its native capture after 30 seconds (`track.release()`); stopping a screen share no longer fails when it is the only thing published; client telemetry leaves as wire version 2; and the React Native notices render the client's call events. The `typesVersions` map of `chalk-react` and `chalk-react-native` now lists every subpath.

### Other packages

- `@q9labsai/chalk-whiteboard`: on a narrow screen, opening the board's drawing tools with the keyboard moves focus to the first tool.
- `@q9labsai/chalk-assets`: patch release that goes with the camera backgrounds change.
- `@q9labsai/facehash` has no changes; it advances with the coordinated release.
- Advance the seven synchronized Chalk SDK packages to 6.0.0. `@q9labsai/recording-presentation` stays at 0.1.1.

## 5.5.0

- Add a hosted `/mcp` endpoint with 33 curated tenant-scoped tools for Claude Code, Codex, and other Streamable HTTP clients. Authenticate with existing tenant API keys and enforce the same scopes, tenant policy, and operation budgets as the API. See [MCP setup](docs/mcp.md). Sign in to the hosted server with OAuth as well as an API key.
- Download clean UTF-8 transcript text from the dashboard and the public `GET /v1/tenants/{tenant_id}/transcripts/{transcript_id}/text` route. Existing JSON transcript API routes remain available.
- Add an account transcript language default and an inheritable Space override. Fixed languages pin Whisper; Auto uses silence-trimmed MAI transcription and fails retryably when that provider is unavailable, with no fallback to Whisper. Record the resolved mode on jobs and transcript documents.
- Support Chalk's own SFU as a media provider next to Cloudflare. Spaces still use Cloudflare unless the deployment enables the own SFU for them; an older SDK still gets Cloudflare when it creates an Episode, but it cannot get media from an Episode that already runs on the own SFU: the request fails with `media.client_unsupported` until the app upgrades. The public-invite client and the React Native client declare the own SFU, so a guest who joins by invite link joins a Space that selects `chalk_sfu` on the own SFU.
- Restart ICE in place on the own SFU after a network change before replacing the session, and hold video that the SFU pauses for network reasons.
- Tell Sync when a join starts with media on, so the own SFU forwards it from the first packet.
- Pull remote video only for tiles that are on screen, and cancel size-only viewer downgrades that a tile growing makes obsolete.
- Replace a publish connection that never came up and republish within seconds, and keep the BUNDLE transport when a person explicitly mutes, so unmuting does not rebuild the connection.
- Keep a publication Cloudflare still lists as active through propagation lag, so a new track is not dropped before Cloudflare catches up.
- Report listener-side audio receive health, so a listener who hears nothing shows up in diagnostics.
- Jitter whiteboard reconnect waits, hold the retry timer while a snapshot is in flight, and settle a drawing still saving when Sync rejects it.
- Show one design for every call and dashboard notice, make invite QR codes crisp and scannable, remove the Raised hands section from the People panel, put the call-link-ready popup on the call-details surface, stop the call toast avatar from being cut off, choose the call header's layout from the call's width, and give the join, ask-to-join and entering screens an icon and a black backdrop.
- Dashboard: clearer let-in rows on the call page, a centered empty state for recent calls, and Home call actions in the header row with a fallback card when calls fail to load.
- Advance the seven synchronized Chalk SDK packages to 5.5.0.

## 5.4.1

- Add Cloudflare call timing logs for production diagnostics.
- Answer every SFU offer and retry transient failed pulls within seconds.
- Advance the seven synchronized Chalk SDK packages to 5.4.1.

## 5.4.0

- Share Chalk board controls, notes, surfaces and Follow across web and mobile, including boards started on web and opened in a native tile.
- Add short Space invite links while keeping existing long links compatible; add SDK helpers to parse short links, codes and long links.
- Preserve a person's requested microphone and camera state through short reconnects when Sync has no newer host-stop evidence, while still pausing after long or uncertain drops.
- Keep media-toggle clicks through connection replacement and wait for media readiness during call startup and recovery.
- Retry publication recovery after the SFU withdraws a track, replace expired receiver sessions, and keep unrelated audio and video flowing while senders retire.
- Show full call names in desktop and phone header-button titles when names are truncated.
- Advance the seven synchronized Chalk SDK packages to 5.4.0.

### Media-recovery pause

After reconnecting, the SDK no longer turns off a microphone or camera just because Sync's record is missing. It turns the source off when Sync recorded a host stop newer than the person's own on. It also turns the source off when the drop lasted at least 60 seconds or the SDK cannot prove that it was shorter. An uncertain drop includes a clock that stepped backward or jumped, or a page that froze, resumed, or was discarded. Otherwise, capture resumes without another tap. A hidden tab alone does not count as a long drop.

There is one hidden-tab exception. If a tab stays hidden for more than five minutes and has no live WebRTC connection, Chrome runs timers only once a minute. A short drop can then look long, so the source turns off until the person taps again.

This rule applies only to a connection whose `welcome` carries `media_off_reason`. On any other Sync version, the SDK keeps the old rule. That rule pauses a wanted-on source when Sync's record is missing or off.

A lost or late pong never makes a drop look shorter. A pong pairs with the oldest ping in flight. A mismatch can pair it only with an older ping. If the oldest ping goes unanswered for 60 seconds, the SDK replaces the Sync socket through its normal reconnect. Proof of contact resumes on the new socket. This rule assumes Sync sends exactly one pong for each ping.

### Short invite links

Public Space invite links now use short codes, such as `https://chalkmeet.com/abc-defg-hij`. The API accepts the invite code anywhere it accepted a `cspi1` invite token. Existing long links continue to work.

React Native requests receive short links only when they send `X-Chalk-Invite-Format: code`. Shipped native builds therefore keep receiving long links. The React Native SDK adds `parseChalkInviteLink` for short links, bare codes, and long links. `parseSpaceInviteLink` is unchanged. The client SDK adds `parseInviteCode`.

### SDK change details

- Board tools, notes, surfaces, and Follow are shared with mobile. The app subscribes to board presentation before a native tile opens, so boards started on web appear in the app. Web and native renderers preserve authoritative view owners, reconnect ordering, bounded camera animation, and the 100% opening-fit cap.
- A microphone or camera click during a media-connection replacement is applied instead of dropped. For example, a click during a move to a fresh SFU connection waits for the call to become live again. The click fails only if the call ends or does not reconnect in time. A quick mute followed by unmute therefore ends unmuted.
- Local media recovery keeps retrying after a publication is withdrawn until a fresh publication is available.
- During call startup and temporary recovery, the SDK waits for camera and microphone readiness instead of reporting a connecting error after a successful toggle. The wait is bounded and preserves the original failure feedback. Native call controls show pending state. The call socket stays open through temporary iOS permission prompts.
- When retiring a sender that does not own the bundled transport, the SDK keeps other audio and video flowing. It rebuilds conservatively when bundle information is missing. It retries republished remote tracks promptly with per-publication backoff that survives presence changes. It replaces expired receiver sessions even while old browser tracks remain live. React attaches replacement audio track objects even when their IDs are unchanged.
- Desktop and phone header buttons show the full call name in the native title when the visible name is truncated. The Call details label and tap behavior stay unchanged.

**Deploy order:** apply migration `20261031120000_sync_media_stops`, then finish the Sync rollout with `media_off_reason_v1` on every instance, then release this SDK. Do not release the SDK while old and new Sync run side by side. An old instance can commit a host stop without filling the new table. A new instance can then advertise the extension without that evidence.

## 5.3.1

- Keep the PeerConnection open until durable Leave confirmation when a background media-publications request is rejected, while stopping camera and microphone capture immediately.
- Fix tooling advisories in glob, minimatch, and node-forge without adding them to runtime dependencies.
- Gate staging and promotion on real-SFU Leave acknowledgements compared with the same-session 5.2.6 baseline, including a publications-403 fault.
- Advance the seven synchronized Chalk SDK packages to 5.3.1.

## 5.3.0

- Stop local media and fire `onLeft` immediately when leaving an Episode, while allowing up to 40 seconds for the durable Leave acknowledgement during provider cleanup.
- Let one person join an Episode from several devices, with verified identity and device hints, automatic microphone mute on the additional device, and no playback of their own audio.
- Recover bounded receive stalls and failed sender closes while preserving working media.
- Preserve the original SFU transport failure and return HTTP 499 for caller cancellation.
- Retain timestamped transport diagnostics in encrypted real-call proof evidence.
- Update Sync's TLS hostname verification dependency to ssl_verify_fun 1.1.8.
- Advance the seven synchronized Chalk SDK packages to 5.3.0.

## 5.2.6

- Reuse microphone and camera senders after short browser capture interruptions, keeping capture disabled until a fresh user enable. Republish after long interruptions before trusting an expired provider track, and detach again if capture is interrupted during reattachment. Report interrupted owned capture as unavailable to other participants through the existing Sync pause command. Include a bounded replacement cause on the first SFU track request after a media connection is replaced.

- Keep audio flowing during sender retirement by backing off failed pulls per publication and retiring tracks only within their BUNDLE transport.
- Show the full call name in the call-name buttons' tooltips.
- Advance the seven synchronized Chalk SDK packages to 5.2.6.

## 5.2.0

- Advance the seven coordinated Chalk SDK packages to 5.2.0. `@q9labsai/recording-presentation` remains at 0.1.1.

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

### board-frame-clock

Keep Follow active when Bring everyone moves to a wider board view, without a brief zoom overshoot at the start of the animation.

### board-stage-motion

Keep the live whiteboard free of stage translation and scaling animations so
switching between a participant and the board preserves the full canvas and
accurate drawing coordinates. Other stage tiles keep their existing motion.

### brand-single-chalk-mark

Replace the retired colourful four-stick logo with the monochrome single chalk stick and dust in the distributed SVG assets and React Logo variants. Preserve existing asset filenames and component props. The React Logo now takes its default colour from the surrounding text colour.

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

### phone-board-notices-next-release

Float faces over a phone board, and keep call notices off the call's controls.
On a phone, an open board now fills the stage and up to three faces float at
its right edge, with short name tags. Notices sit between the header and the
controls under them. A call shorter than 620px, such as a landscape phone or a
short embedded call, puts every notice in a notice button in the header, which
lists each one whole and announces it once to screen readers; a taller call
shows the newest three and puts older ones in the button. A notice in the
button starts its timer only once it shows. The header stays visible while
the button holds notices. Long names, links and error tokens wrap inside
their notice, and a long call name shortens to make room for the timer and
the notice button. A screen share beside a short board always keeps its own
tile when there is no explicit cap. A capped strip or floating column counts
shared content and its overflow button against that cap; folded shares stay
readable in the shared-content overflow. One text-only announcer handles
notice speech independently of its stage or header presentation.

New optional props: `ToastStackProps.onFold` reports the ids of the notices
the stage has no room for, `ChalkToastProps.announce` lets a host that already
announced a notice keep its toast quiet, and `SpaceHeaderProps.notices` places
a control before the people button.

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

### safe-media-command-guidance

Show safe, source-aware guidance for media command failures across call controls,
keyboard shortcuts, screen sharing, and media request dialogs. Preserve the
existing onCommandError MediaSource argument and provide extended media context
in an optional third argument. Keep disable-failure wording neutral and explain
unsupported speaker selection without suggesting a retry. Preserve start/stop
intent in failure guidance and retries; show terminal guidance for withdrawn
media requests and other non-recoverable failures.

Distinguish device selection, speaker tests, and incoming requests in media error
guidance. Cover every client failure code with an operation-aware policy and only
offer retry when the exact failed media command can be replayed.

Preserve request context in the integrated Chalk dialog and show safe terminal
guidance without retry for unknown runtime failure codes.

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

- Client: add `media.captureCameraPreview()` for unpublished camera capture with post-permission device refresh. It shares live or pending camera capture; callers release a preview handle.
- React: add optional `captureCameraPreview` to `DevicePopover` and `ControlBarSurface`, and optional `ChalkMenu.onOpenChange`. Fix camera-menu previews and the keyboard-shortcut dialog flash.
- Board: the call's board shows Chalk's own controls with Follow and Bring everyone. New public APIs: `ChalkWhiteboardView` and `sendView()` in the client, `followingId`, `onFollowChange` and `clickAction` on the React `Stage`, and a headless `WhiteboardCanvas` in `@q9labsai/chalk-whiteboard`. Scene-scoped Follow, Clear and Undo, Redo for undone text, and 100% maximum initial zoom fix earlier board behavior.
- Client: export `isChalkAccessGrantError` from the server entry point, and add `decision_state` and `decision_action` to admission responses.
- React: keep chat messages still while the clock ticks.
- React: add optional `CallLimbo.className` for the message card, and lift call notices clear of an open reaction tray.
- UI: round call corners and lift board messages in the stylesheet.
- UI: stack call notices below the reaction tray instead of over it.
- Client: accept a server-selected media replacement during access refresh, so rejoining with an expired media token works. Add optional Sync health to connection snapshots and the `connection.sync_hello_timeout` error code.
- Client: keep access, Sync, SFU and recovery failure codes and whether they're recoverable in join rejections, snapshots and error events. React: show guidance for the startup step that failed, with a public error-code reference.
- Client: return recoverable `media.timeout` when media confirmations run out, and recoverable `collaboration.unavailable` when a reaction acknowledgement times out after five seconds. React and React Native: keep recovery notices non-blocking, and disable reaction sending and media enable controls until Sync is live.
- Client: recover from a rejected Sync state update through one fresh snapshot, ending in the new `connection.state_digest_recovery_failed` code if that fails. Bound Sync and whiteboard WebSocket opening attempts to 10 seconds by default, or in React Native to 30 seconds or `syncStartupTimeoutMs` (10 to 60 seconds). The whiteboard, and Sync once the call is live, retry a timed-out attempt. During first join the startup wait decides, so a Sync socket that never opens fails the join when that wait ends instead of retrying. Capture a fresh microphone after its track ended.
- Client: report a chat send that Sync refuses for sending too fast as recoverable `command.rate_limited`, and one it refuses while overloaded as recoverable `collaboration.unavailable`, instead of `chat.payload_invalid`.
- React: label screen shares of unknown surfaces plainly.
- React Native: size the call from the enclosing safe-area frame instead of the window, so calls in a smaller container lay out for that container.
- React Native: render registered native WebRTC host components so remote screen shares and camera video stay visible.
- React Native: an app's Android `./gradlew check` no longer runs Chalk's own module API compatibility check.
- Advance the seven coordinated Chalk SDK packages to 5.1.0. `@q9labsai/recording-presentation` remains at 0.1.1.

## 5.0.1

- React Native: fix the Android 11 crash when joining a call by keeping API 31 audio listener types out of React Native module signatures.
- Advance the seven coordinated Chalk SDK packages to 5.0.1. `@q9labsai/recording-presentation` remains at 0.1.1.

## 5.0.0

- Keep the whiteboard reconnect watchdog running when an injected wall clock moves backward. Persisted operation timestamps still use wall time.
- Add package-local release notes for all eight public packages. Seven packages use 5.0.0; `@q9labsai/recording-presentation` advances independently to 0.1.1 for the 24-reaction validator.
- React participant tiles accept a normalized `audioLevel` for voice-responsive speaking rings and generated avatars.

- Align quick reactions with the call design: 👍 ❤️ 😂 😮 🎉 👏.
- React: ChalkCopyButton supports an optional visible label for diagnostics; icon-only defaults are unchanged.
- React: Export ControlBar and SpaceHeader at the package root. ControlBar command errors retain public `ClientFailure` codes and the originating media source; optional `callLinkOpen` and `onCallLinkToggle` props let the call-link card own its toggle.

### Added (React Native)

- Added a new React Native `Chalk` call view with `ChalkProps`: header, stage, dock, sheets, menus and toasts, drawn inside the safe area on phone and iPad.
- Added `colorScheme` and `onColorSchemeChange` to `Chalk`, with the `ColorScheme` and `Palette` types. The call is dark by default.
- Added call sounds and haptics to `Chalk`, with `soundsEnabled` and `onSoundsEnabledChange`.
- Added `onRejoin` to `Chalk`, which Rejoin and Try again on the status page call. The app gives the arrival back and renders `Chalk` with a new client, because the client that left or ended can't join again.
- `Chalk` lays out the call itself: Spotlight and Grid with justified rows and a "+N" tile, the active speaker moving into the spotlight, pinning, facehash tiles for cameras that are off, screen shares sized to their shape, and a shared board shown view-only. iPad uses the phone layout in 5.0.0.
- Added `inviteLink` to `Chalk`. The dock adds an audio output button with route choice. More adds raise hand, reactions, copy and share link, recording for hosts, Chat with an unread dot, and the Layout switch. Tapping the call name opens call details with the link, a QR code, appearance and sounds.
- `Chalk` adds the People and Chat sheet: waiting room, raised-hands queue, host mute and remove, chat with photos and files, a photo viewer and new-message notices.
- `Chalk` covers the call while it joins or reconnects, and shows a page when the call is over: you left, the call ended, it couldn't connect, or the host removed you, each with Rejoin or Try again and Home.
- Added `onOpenSettings` and `resumedAfterSettings` to `Chalk`. When the microphone or camera isn't allowed, the notice offers Open Settings, and after iOS restarts the app the call rejoins and says it can use the device now.
- Added `ChalkArrival` for the screens before a call lets someone in: asking to join, turned away, and the call is full.
- Added call notices for people joining and leaving, a host muting you, a request to unmute or turn on your camera, a new host, a share ending, recording starting and stopping, and a camera or microphone another app is using.
- Added the `@q9labsai/chalk-react-native/ui` entry: `ChalkUI` with the call's theme, icons and primitives, so an app's own screens can match the call.
- BREAKING: leaving no longer calls `onLeave` straight away. The "You left" page shows first, and its Home button calls `onLeave`.
- Added the development-only `@q9labsai/chalk-react-native/dev` entry: `setMeasurementRegistry` reports each call surface's frame and declared style by testID, and `setDevScenario` opens a sheet or menu and draws fake video in tiles. Require it behind `__DEV__` so release bundles leave it out.
- BREAKING: `@q9labsai/chalk-react-native` now needs `react-native-reanimated`, `react-native-worklets`, `react-native-gesture-handler`, `react-native-safe-area-context`, `expo-audio`, `expo-haptics`, `expo-clipboard`, `expo-document-picker` and `expo-file-system` as peers, and no longer needs `@hugeicons/core-free-icons` or `@hugeicons/react-native`.

### Mobile app

- The app is rebuilt on the new `Chalk` call view, with a new Home (recent calls, Start a call, Join with a link), name step, icon and splash, in Dark and Light.
- A call that asks the host first shows "Asking to join" and joins once you're let in, with Ask again after a refusal and Try again when the call is full.
- Pressing back on Android during a call keeps the call going.
- Status pages and recent calls show the call's name, or the link's code for a call without one.
- Phones can rotate, so the call works in landscape.
- Fixed a crash on every join in iOS builds: Expo's Babel object-spread assumption read the Effect library's `Exit` getters too early.

### Removed (React Native)

- Removed the React Native `ChalkFeatures` public export.
- Removed the React Native `ChalkTheme` public export.
- Removed the React Native `ChalkThemeTokens` public export.
- Removed the React Native `SpaceLayout` public export.
- Removed the React Native `Entrance` public export.
- Removed the React Native `EntranceProps` public export.
- Removed the React Native `EntranceSettings` public export.
- Removed the React Native `Logo` public export.
- Removed the React Native `LogoProps` public export.
- Removed the React Native `LogoVariant` public export.
- Removed the React Native `Theme` public export.
- Removed the React Native `createNativeTheme` public export.
- Removed the React Native `@q9labsai/chalk-react-native/android` entry point.
- Removed the React Native `@q9labsai/chalk-react-native/ios` entry point.
- Removed the React Native `@q9labsai/chalk-react-native/ios-phone` entry point.
- Removed the React Native `@q9labsai/chalk-react-native/ios-pad` entry point.
- Removed the React Native `@q9labsai/chalk-react-native/macos` entry point.
- Removed the React Native `@q9labsai/chalk-react-native/theme` entry point.

- BREAKING: removes Episode diagnostics producers, credentials, backend, CLI and the diagnostics-contracts package.
- Remove Episode Debugger launch and diagnostic-reference UI props from the React SDK. Local connection diagnostics and recording instrumentation remain.

- BREAKING: Classic is the only UI style. Removed the skin option, skin context, hand-drawn rendering helpers and drawing-only primitive props (`seed`, `roughness`, `filled`, `scribble`).
- BREAKING: Removed feedback report submission, UI, collection helpers and operator endpoints.
- BREAKING: removes client telemetry, preset palettes, textures, background-effect controls and icon animations. Light/dark mode, custom tokens and fun avatars remain.
- BREAKING: removes RealtimeKit, public status, Tenant invitations, audit-log and Users API operations and the regions catalog.
- BREAKING: leaving a call is instant. A guest leaves with no dialog and a host gets a menu with Leave call and End call for everyone, so the preview `LeaveDialog` and `JoinFailedScreen` are removed, along with `PreviewStatus` and `PreviewEpisodeEnded`.
- The pages shown before and after a call are one dark page with round icon actions. `Chalk` takes `onRejoin` and `onHome`; the page no longer shows the Episode id, timing or a "Leaving" screen.
- This release is not yet published. Existing v4 integrations stay on v4 until their applications upgrade.

All notable public changes to this project will be documented in this file.

This changelog starts from the public-source cleanup. Earlier internal release
notes were archived privately before publication because they included
deployment, customer, and incident-specific detail that is not appropriate for a
public repository.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.1.17] - 2026-10-13

### Fixed

- Normal Episode endings now reach `left` and emit `episodeEnded` once without an `error` callback; React fires `onEpisodeEnded` once and `onLeft` once without `onError`.
- Participant removal now closes locally in `left` without an Episode-ended or error callback, using the authoritative self-removal event or terminal recovery reason rather than absence from a roster.
- Joining an already-ended Episode rejects with `episode.ended`, remains `failed`, and reports the ended message; it does not fire joined, left, or Episode-ended callbacks.
- Connection failures caused by unavailable Access now expose `access.unavailable` in the connection snapshot and error callback. Failed scheduled refreshes keep retrying every five seconds, even after expiry, without changing connection state or emitting an error.
- Kept transient SDK recovery running in the background without blocking actions or uploads, and healed media failures that occur during Join.
- Rebuilt expired recovery transports and backed off exhausted recovery, access refresh, and publication discovery retries.
- Updated the Sync HTTP transport and workspace HTTP dependencies to patched releases.
- Classified `getAccess` HTTP 408, 425, 429, and 5xx responses as recoverable `access.unavailable` failures for scheduled-refresh retry, and clarified initial-join network and timeout failures. Other non-OK responses and malformed grants remain `access.invalid`.
- Updated the locked undici dependency to 7.29.1 to address GHSA-3wwx-pv8p-q78v.
- Updated transitive brace-expansion and fast-uri dependencies to their security-fixed releases.
- Dropped Capture RTP packets when the latest fenced Episode plan no longer authorizes their source, including while provider reconciliation is pending.
- Kept Space joins available when a camera or microphone is missing, busy, constrained, or permission-denied. Participants enter with working devices and receive one recoverable, device-specific capture error; React shows the warning after entry.
- Let a Participant muted by a moderator publish again without a reload: the request that `getAccess` receives now carries `replaceMediaConnection`, and `participants.issueAccess` takes that request.
- Fetched chat messages that arrived out of order, so every Participant sees the same history.
- Kept media state updating after many media changes in one Episode.
- Ended an empty Episode after its linger.
- Exported Recordings that contain whiteboard content, a camera that changes resolution, or a Participant whose media never arrived.
- Kept a Recording that reaches its time limit and a Recording whose tracks change while Capture starts.
- Bounded recorder fleet inventory polling so the provider request limit no longer blocks new Recordings.
- Moved the API and recorder services to Go 1.26.9 and cleared the open npm advisories.
- Stopped the whiteboard from uploading the whole board every 20 seconds: each change is sent once, the end of a stroke no longer arrives up to 25 seconds late, and a stroke drawn while the board loads is kept.
- Kept a writer's whiteboard syncing after one long continuous stroke: an element over the stored size is sent as a smaller copy, and an element that cannot be sent is reported once through `onSubmissionError` without holding back the rest.
- Kept the stacking order of whiteboard elements when a board is loaded: a browser that joined, returned or reconnected no longer gave about a quarter of the elements new order keys and sent them back to the class.
- Kept students receiving the whiteboard through a long handwriting class, and exported its Recording.
- Delivered whiteboard changes in order when two Participants write at the same moment, instead of reloading every board, and kept every whiteboard connected while a board copy is being sent.
- Painted freehand whiteboard strokes in Recordings, and exported a Recording whose whiteboard was presented before Capture was ready.
- Kept a camera's recorded clock true through a stall, so the recorded picture no longer runs ahead of the sound or freezes at the end.
- Completed Transcripts whose provider segments overlap in time.
- Started several Episodes of one Tenant at the same moment without a server error.

### Added

- Added the managed Cloudflare SFU recording capture runtime with fenced worker leases, Pion RTP capture, KMS envelope encryption, server-owned R2 bundle allocation and verification, durable Sync ready/stopped callbacks, and inspectable journey and trace signals.
- Added a `participant.left` Event with reason `episode_ended` for every Participant still present when an Episode ends.

## [4.1.16] - 2026-10-02

### Added

- Added SDK policies and React controls to hold offline actions and ask whether to send them after reconnecting.
- Added tab-scoped Episode rejoin helpers that preserve Participant identity and microphone and camera choices after reload, with a React audio-resume control when browser playback is blocked.
- Added camera simulcast for low-layer Capture while preserving Firefox camera quality and low-bandwidth frame rates.
- Added reconnect tracing across Sync, media, and browser and React Native connection recovery.
- Added typed server-only access refresh state and refreshed Recording and Transcript lifecycle Event contracts and integration documentation.
- Added generated API contracts for Tenant invitations, protected member removal, member names and emails, password reset, and retrying Recording Exports.
- Added Automatic Space Entrance preparation to pre-warm Capture before joining.

### Fixed

- Made Episode re-entry and reconnect recovery reliable, cleared stale Participant state, and fenced Whiteboard recovery traffic and scene resets.
- Showed a lightweight notice during short network drops and escalated it to a blocking React dialog after ten seconds of continuous disconnection, clearing both surfaces on recovery.
- Kept Episode toolbar controls visible and wrapped them on narrow screens, reserved space for the mobile self-view, and prevented mobile Entrance clipping.
- Allowed safe retries for failed Recording Exports from the React Recording history panel.
- Refreshed remote Cloudflare SFU publications on Sync media projection changes and reduced redundant recovery work, retaining periodic reconciliation as a backstop.
- Bounded Cloudflare SFU signaling, negotiation, and credential refresh deadlines so stalled media operations release controls and preserve recoverable timeout messages.
- Resumed camera and microphone media on existing publications after re-enable without exhausting media sections or losing remote playback.
- Paused media senders immediately, preserved rapid off/on command ordering, and restored sender state when Sync rejects a command.
- Closed forced-muted tracks, required fresh publications on re-enable, and recovered promptly without restoring other forced-off sources.
- Stopped receiver playback when projected media state is off, preserved self-paused state across coordinator recovery, and retried remote tracks when their media projection resumed.
- Preserved healthy remote streams, recovered ended tracks, and surfaced per-track pull failures with bounded retries for empty tracks.
- Updated generated API access contracts to match tightened authorization checks.

## [4.1.15] - 2026-08-25

### Fixed

- Bounded Cloudflare SFU recovery when a persisted remote publication no longer resolves to a provider track, while allowing a newer publication cursor to recover normally.
- Propagated the authoritative Episode start time to connected SDK surfaces so live duration displays advance correctly.
- Restored durable Episode diagnostic acknowledgements and production CLI inspection without weakening operator credential or HTTPS requirements.

## [4.1.14] - 2026-08-24

### Fixed

- Recovered public Space media connections after stale access grants while bounding Sync and Whiteboard reconnect backoff.
- Made production diagnostics references inspectable from the CLI when participant projections are empty.

## [4.1.13] - 2026-08-23

### Added

- Added durable, bounded diagnostics for Whiteboard transport recovery, browser RTC state, Cloudflare SFU failures, and Sync diagnostics export health.
- Added a fail-closed Sync diagnostics health check and a production uptime monitor that reports exporter degradation without stopping collaboration traffic.

### Fixed

- Recovered stale Cloudflare media sessions before negotiation and replaced sessions after retryable provider failures, so Participants can enable media after a dormant join.
- Reconnected a Whiteboard after its Sync transport closes, while preventing stale sockets and delayed callbacks from taking ownership of the recovered Board.
- Fixed Sync retention cleanup so expired Episode collaboration data no longer removes shared Space state that newer Episodes still use, and cleanup failures now report safe diagnostic classes.
- Kept Sync retention cleanup on the current Space chat prefix and allowed expired screen-share leases to be removed, so cleanup cannot create an interior message-sequence gap or remain blocked by stale leases.
- Kept public Space lifecycles active while an Episode still has a joining, active, or leaving Participant, so the creator leaving no longer ends the Episode for everyone else.
- Bound managed API and Sync telemetry identity to each release manifest so deployments cannot serve current images under stale release metadata.

## [4.1.12] - 2026-08-23

### Added

- Added Chalk Feedback across the React, React Native, web, mobile, and
  Dashboard surfaces. Bug reports, feature requests, and other feedback carry
  a removable screenshot plus bounded Journey, trace, runtime, and diagnostic
  evidence to a Chalk-only operator store and investigation CLI.
- Added public docs at `/docs` with Why Chalk, a working Quickstart,
  first-class TypeScript, React, and React Native guides, product concepts,
  feature guides, webhooks, public API guidance, local search, and responsive
  keyboard-friendly navigation.
- Added canonical metadata, structured data, a sitemap, crawler guidance,
  `llms.txt`, and a product-led social preview to the public web app.

- Added a shared animated `Logo` to the React and React Native SDKs. Its chalk
  sticks orbit by default and burst immediately on hover, focus, or press while
  the wordmark stays still; the web app now uses the same component.
- Added QR invite sharing, safe diagnostic references, optional Space
  descriptions, Entrance media-device selectors, capability-aware admission
  requests inside Participants, and Funavatars to the React SDK Space.
- Added `web` and `mobile` shipment targets to the affected-workspace gate, so
  shared SDK changes can validate one consumer lane without hiding shared,
  non-platform, global, or directly changed work.
- Added typed `classic` and `chalk` skins to the web React SDK theme. Classic is
  the default, the existing hand-drawn treatment remains available as Chalk,
  and either skin composes independently with every typed palette and texture.
- Added deterministic hand-drawn chalk controls across the React SDK Entrance
  and Space, plus public chalk buttons, fields, toggles, panels, menus, dialogs,
  alerts, sliders, badges, and loading primitives for custom SDK surfaces.
- Wired the React SDK sound cues: join, leave, chat, hand raise, and reaction
  cues from the shared assets play on Space changes, on by default behind the
  new `sounds` feature and a Settings toggle.
- Added a System, Light, and Dark theme choice to the dashboard account menu.
  The preference is remembered across visits and applied before the first
  paint, and it covers the dashboard, Space administration, and every chalk
  popup. Landing and legal pages stay on the paper palette.
- Added exact-SHA, component-aware managed release manifests and a manual
  release workflow that builds only the changed API or Sync image while
  carrying the stable component digest and provenance forward.
- Added a versioned SSM host deployment controller with fail-closed runtime
  inputs, health-gated promotion, automatic rollback, and exact secret restore
  after reboot.
- Added a local-first web release runner that builds one cached artifact,
  verifies staging by default, supports an explicit staging bypass, and reuses
  the same path as the CI fallback.
- Added a product-first landing journey for Account creation, dashboard entry,
  invite-link joining, and SDK discovery, backed by the official technology
  marks distributed through SVGL.
- Added an original responsive editorial illustration system to the landing
  page and distilled its shipped capabilities inventory into four readable
  groups.
- Added routed Space administration pages with readable configuration,
  Episode history, and separate details and Join Space actions.
- Added authenticated Dashboard Space entry by slug. Opening a Space now reuses
  its live Episode or starts one, admits the Dashboard Account as a stable
  Participant, and leaves only that Participant when the page closes.
- Added account-scoped Episode Debugger launch links to Episode details and the
  Developer page, with safe Episode references that resolve to canonical
  diagnostics only after tenant authorization.

### Changed

- Nested microphone input and speaker selection behind the Entrance microphone
  control and camera selection behind the camera control. The SDK preview now
  uses the same light defaults and deterministic device contract as the real
  Entrance, and its primary action keeps the same neutral primary color in
  light and dark themes.
- Reworked the React SDK Space controls, details, Settings, Participants,
  capability requests, Entrance, and exit surfaces into one consistent and
  responsive interaction system. Settings now has one visible surface with a
  combined Audio and video section, and Leave is separate from the
  capability-gated End Episode action.
- Removed the duplicate name-only Entrance, obsolete Settings groups, separate
  admission drawer, and unwired Transcript Space entry points while preserving
  the lower-level transcript contracts.
- Isolated the public Open a Space flow. Each new invite now gets its own
  one-hour Space, while invite joins reuse that Space. Cleanup archives it, so
  unrelated anonymous visitors no longer share durable chat or whiteboard data.
- Restored the React SDK’s pre-redesign Entrance and Space layouts as the
  Classic skin, and rebuilt the Chalk Entrance as a balanced responsive split
  between the camera preview and entry form.
- Rebuilt the React SDK Space stage on one measured renderer for both skins.
  Participants, each live screen share, and the open whiteboard are all stage
  tiles: any tile can be pinned or become the primary, spotlight shows one
  primary with a strip, and grid keeps tiles equal. Overflow pages instead of a
  "+N more" tile, tiles keep their video element across layout and page
  changes, and speaking and active-speaker come from sync presence. `Stage`,
  `buildStageItems`, `StageItem`, and `StageLayout` are exported; the
  `showScreenShareIndicator` and `screenShareContent` grid props are removed and
  `isVideoEnabled` now means the camera alone.
- Made the SDK preview gallery share a real captured canvas track and offer
  9- and 12-Participant rosters, so the stage renders live rather than behind a
  mock overlay.
- Brought `/sdk-preview` Entrance and Space states to production-surface parity
  with deterministic local media, device, whiteboard, lifecycle, admission,
  diagnostics, capability, feature, and theme controls. The tweaker now drives
  stable URLs while the visible Settings and End Episode controls exercise the
  same preview state.
- Replaced the React SDK Space side panels with one right-hand drawer in both
  skins. Chat, People, Transcript, and Admission dock as a full-height column
  that pushes the stage on wide screens and slide in as a sheet over a scrim on
  narrow ones; the drawer animates open and closed, honours reduced motion,
  closes on Escape, and returns focus to the control that opened it.
  `AdmissionPanel` gains an `onClose` prop and close button.
- Made React SDK Space grid tiles fill the stage: tiles now stretch to their
  whole cell instead of holding 16:9, so no band of empty stage is left around
  2, 9, or 12 Participants, and only absurdly tall or wide cells clamp to a
  3:4–21:9 range. `minTileHeight` joins the grid fit options and the aspect
  list is gone. Redesigned the tile name chip as one dark glass pill with the
  name, a red muted mark, and a yellow raised-hand mark, in both skins.
- Redesigned the React SDK Space chrome around the stage. The header is now a
  slim ghost bar with a Layout menu (Spotlight, Grid, Presentation) and Info
  next to Settings, the participants button leaves the header, the stage
  reaches further down under a floating control bar, and Share and Board
  join the bar. Presence is shown in the tile chip and as a soft halo on the
  avatar rather than a frame; the chip scales with the tile. Pager arrows sit
  at the strip edge with quiet dots, and the drawer docks as an inset card
  aligned with the stage. Reactions get a compact tray and a calmer float.
  The SDK preview gallery now enables the same features as the Space (share,
  whiteboard, sounds, info) and publishes a silent microphone track for
  unmuted Participants so speaking renders as it does live.
- Rebuilt the dashboard sidebar on a shadcn-style primitive: a chalkboard-dark
  panel with a collapsible icon rail, tooltips, a keyboard toggle, persisted
  state, and a drawer on small screens.
- Made the local API gate own its isolated migrated PostgreSQL database, expose
  every integration-test database alias, run independent checks in parallel,
  and avoid duplicate vet work in `go test`.
- Removed the unfinished standalone API performance harness. A replacement can
  return when it has stable workload, latency, and regression contracts.

### Fixed

- Made knock-mode Space arrivals create and replay their admission request from
  the locked arrival's Tenant and Space scope instead of returning a false
  idempotency conflict after the arrival was saved.
- Kept a newly created public Space admitted while its index URL becomes the
  canonical invite route, so that route ownership cannot leave the creator and
  archive the Space before another Participant arrives.
- Kept app-route fallbacks separate from public pages and static assets, so
  deep links load the SPA shell without redirect loops or incorrect asset
  content types.

- Removed the faint fill behind the floating Space controls and gave raised
  hover states enough vertical clip space to remain fully visible.
- Fixed Episode Debugger live evidence reconnect loops by replacing oversized
  streamed snapshots with compact refill directives and bounding every SSE data
  line to the browser decoder limit.
- Fixed the sidebar navigation labels, which the chalk reset drew over the
  utility classes that were meant to colour them, leaving them barely legible
  on the dark panel.
- Fixed the tenant switcher, which threw when it labelled its group of Tenants
  outside a menu group.
- Fixed chalk popups reading the theme once when they opened, so a menu, a
  tooltip, or a toast no longer keeps the old palette after the theme changes
  underneath it.
- Serialized web releases across SHAs, added guarded stale-lock recovery, and
  made manifest component ordering match runtime validation.
- Fixed the web release preflight, which read the pinned Wrangler version from
  the workspace before installing it and so failed on every fresh checkout.
- Fixed chat attachment reservation against the Space-scoped stream schema and
  corrected cleanup fixtures so historical Whiteboard scenes do not violate
  the one-current-scene constraint.
- Fixed named Dashboard joins so broker invite capabilities cannot silently
  connect Participants to a different Space, and ensured every Episode's
  authoritative start time, webhook Event, history row, and Episode Diagnostics
  root commit together.
- Stabilized the landing hero headline, removed decorative eyebrow labels from
  the primary product surfaces, and made the local SVGL marks valid standalone
  browser assets.
- Rebuilt the Dashboard and Episode Debugger into responsive, keyboard-friendly
  product surfaces with dependable navigation, readable tables and dialogs,
  complete-row affordances, and accessible mobile controls.
- Fixed Dashboard Space and Episode navigation so active Spaces are directly
  openable, Episode history links back to its Space, duplicate Space names show
  their slug, and empty diagnostic references no longer claim healthy evidence.
- Fixed server SDK AccessGrants dropping the optional diagnostics credential,
  which prevented browser Episode evidence from being captured.
- Fixed the hosted Episode Debugger so canonical diagnostic snapshots load
  directly after an alternate Episode reference resolves, including Episodes
  whose empty projections serialize required arrays.
- Fixed browser Sync startup recovery so a healthy connection is not replaced by
  stale queued snapshots, restored the Space Entrance, expanded the live Space
  across its host viewport, and made creator cleanup survive page unloads.
- Fixed the live Space diagnostics action so embedding apps can open the current
  Episode in the gated Episode Debugger on React and React Native.
- Fixed the guarded npm publish workflow for pnpm 10 and made release dispatches
  target `Q9Labs/chalk` explicitly.

## [4.1.11] - 2026-08-20

### Fixed

- Remounting Board refreshes the authoritative Sync snapshot even when an in-memory snapshot has the same revision.

## [4.1.10] - 2026-08-20

### Fixed

- Reopening Board refreshes the current durable scene instead of replaying a stale cached snapshot.

## [4.1.9] - 2026-08-20

### Fixed

- Made immediate Board reopen wait for replayed edits before loading its snapshot.

## [4.1.8] - 2026-08-20

### Fixed

- Preserved Board edits when a Participant closes the Board immediately after editing.

## [4.1.7] - 2026-08-20

### Added

- Added one `cspi1` public link and one API-owned arrival flow for every Space,
  including capability-first web and native clients, Dashboard link controls,
  `open` and `knock` admission, browser and native Guest credentials, and
  Cloudflare SFU and RealtimeKit media access.
- Added managed public Space creation with configurable bounded retention,
  durable cleanup and archive retries, and Episode-scoped Chat and Whiteboard
  content that cannot expose a prior Episode to a public Participant.

### Changed

- Made Space creation materialize its public invite in the same database
  transaction and made public arrival, refresh, leave, rotation, disablement,
  approval, denial, audit, tracing, and status use the API control plane.
- Added provider-neutral SDK media access and production RealtimeKit adapters
  for browsers and React Native while preserving the Cloudflare SFU path.

### Fixed

- Kept public invites compatible with browsers that send B3 tracing headers.

- Made managed migration repair apply only explicitly allowed missing
  checked-in migrations before the exact release target, while rejecting any
  other out-of-order gap.
- Kept managed release validation bound to the manifest migration target while
  accepting only the bounded missing-version arguments rendered by the release.

### Removed

- Removed both Episode broker workers, their public routes and cookies, the
  legacy 43-character invite format, and their runtime, monitor, development,
  mobile, and bootstrap configuration.

## [4.1.6] - 2026-08-20

### Fixed

- Kept the Board presentation command bound to its Whiteboard transport, so
  opening Board updates the shared Stage instead of failing before Sync sees it.
- Made managed releases apply their exact database migration target before API
  and Sync start, and made API readiness fail when the database schema is behind.
- Fetched managed runtime inputs in AWS SSM batches of at most 10, so releases
  can add required inputs without exceeding the service request limit.
- Created new Podman secrets without replacement mode on Podman 4.9, and removed
  candidate-only units when a managed release rolls back.
- Started the dedicated migration binary as the one-shot container entrypoint,
  so managed releases use the mounted owner database URL instead of API defaults.

## [4.1.5] - 2026-08-19

### Fixed

- Made Board presentation shared across every Participant in an Episode, focus
  it ahead of an active screen share, and keep the scene intact across
  close/reopen by flushing the final pending drawing before the canvas unmounts.
- Kept Board presentation safe during rolling upgrades and replay recovery:
  older Sync servers get the legacy handshake, older clients keep their exact
  wire shape, and a recovered connection refreshes shared presentation state.

## [4.1.4] - 2026-08-19

### Fixed

- Made the React SDK start and await the Whiteboard scene subscription before
  mounting its collaboration canvas, and made snapshot failures stay on the
  reported error path instead of escaping as uncaught synchronous errors.
- Made Cloudflare SFU failures retain an unknown provider error code, scrubbed
  provider message and fingerprint, request and response track counts, response
  size, and trace IDs without recording SDP, credentials, or media identifiers.
- Made managed host secret rotation use Podman's atomic replacement path and
  an actual input pipe, so Podman 4.9 can register new values without deleting
  the stable secret first.

## [4.1.3] - 2026-08-19

### Fixed

- Made React SDK Space sound cues recover when browser autoplay policy blocks
  the first attempt: the pending cue now retries on the next pointer, touch,
  click, or keyboard interaction. Cue audio also follows the selected speaker
  when the browser supports output-device routing.

## [4.1.2] - 2026-08-18

### Added

- Added `web` and `mobile` shipment targets to the affected-workspace gate, so
  shared SDK changes can validate one consumer lane without hiding shared,
  non-platform, global, or directly changed work.
- Wired the React SDK sound cues: join, leave, chat, hand raise, and reaction
  cues from the shared assets play on Space changes, on by default behind the
  new `sounds` feature and a Settings toggle.

### Changed

- Rebuilt the React SDK Space stage on one measured renderer for both skins.
  Participants, each live screen share, and the open whiteboard are all stage
  tiles: any tile can be pinned or become the primary, spotlight shows one
  primary with a strip, and grid keeps tiles equal. Overflow pages instead of a
  "+N more" tile, tiles keep their video element across layout and page
  changes, and speaking and active-speaker come from sync presence. `Stage`,
  `buildStageItems`, `StageItem`, and `StageLayout` are exported; the
  `showScreenShareIndicator` and `screenShareContent` grid props are removed and
  `isVideoEnabled` now means the camera alone.
- Made the SDK preview gallery share a real captured canvas track and offer
  9- and 12-Participant rosters, so the stage renders live rather than behind a
  mock overlay.
- Replaced the React SDK Space side panels with one right-hand drawer in both
  skins. Chat, People, Transcript, and Admission dock as a full-height column
  that pushes the stage on wide screens and slide in as a sheet over a scrim on
  narrow ones; the drawer animates open and closed, honours reduced motion,
  closes on Escape, and returns focus to the control that opened it.
  `AdmissionPanel` gains an `onClose` prop and close button.
- Made React SDK Space grid tiles fill the stage: tiles now stretch to their
  whole cell instead of holding 16:9, so no band of empty stage is left around
  2, 9, or 12 Participants, and only absurdly tall or wide cells clamp to a
  3:4–21:9 range. `minTileHeight` joins the grid fit options and the aspect
  list is gone. Redesigned the tile name chip as one dark glass pill with the
  name, a red muted mark, and a yellow raised-hand mark, in both skins.
- Redesigned the React SDK Space chrome around the stage. The header is now a
  slim ghost bar with a Layout menu (Spotlight, Grid, Presentation) and Info
  next to Settings, the participants button leaves the header, the stage
  reaches further down under a floating control bar, and Share and Board join
  the bar. Presence is shown in the tile chip and as a soft halo on the avatar
  rather than a frame; the chip scales with the tile. Pager arrows sit at the
  strip edge with quiet dots, and the drawer docks as an inset card aligned
  with the stage. Reactions get a compact tray and a calmer float. The SDK
  preview gallery now enables the same features as the Space (share,
  whiteboard, sounds, info) and publishes a silent microphone track for
  unmuted Participants so speaking renders as it does live.

### Fixed

## [4.1.1] - 2026-08-18

### Added

- Added typed `classic` and `chalk` skins to the web React SDK theme. Classic is
  the default, the existing hand-drawn treatment remains available as Chalk,
  and either skin composes independently with every typed palette and texture.
- Added deterministic hand-drawn chalk controls across the React SDK Entrance
  and Space, plus public chalk buttons, fields, toggles, panels, menus, dialogs,
  alerts, sliders, badges, and loading primitives for custom SDK surfaces.
- Added an environment-owned Cloudflare SFU default MediaPlane for new Spaces
  while keeping concrete Tenant-managed provider configuration authoritative.
- Enabled Google sign-in in the managed production API contract with a complete
  OAuth client triplet and the exact Chalk web callback.
- Added a System, Light, and Dark theme choice to the dashboard account menu.
  The preference is remembered across visits and applied before the first
  paint, and it covers the dashboard, Space administration, and every chalk
  popup. Landing and legal pages stay on the paper palette.
- Added exact-SHA, component-aware managed release manifests and a manual
  release workflow that builds only the changed API or Sync image while
  carrying the stable component digest and provenance forward.
- Added a versioned SSM host deployment controller with fail-closed runtime
  inputs, health-gated promotion, automatic rollback, and exact secret restore
  after reboot.
- Added a local-first web release runner that builds one cached artifact,
  verifies staging by default, supports an explicit staging bypass, and reuses
  the same path as the CI fallback.
- Added a product-first landing journey for Account creation, dashboard entry,
  invite-link joining, and SDK discovery, backed by the official technology
  marks distributed through SVGL.
- Added an original responsive editorial illustration system to the landing
  page and distilled its shipped capabilities inventory into four readable
  groups.
- Added routed Space administration pages with readable configuration,
  Episode history, and separate details and Join Space actions.
- Added authenticated Dashboard Space entry by slug. Opening a Space now reuses
  its live Episode or starts one, admits the Dashboard Account as a stable
  Participant, and leaves only that Participant when the page closes.
- Added account-scoped Episode Debugger launch links to Episode details and the
  Developer page, with safe Episode references that resolve to canonical
  diagnostics only after tenant authorization.
- Added one public Space invite contract for customer-managed and auto-created
  Spaces, with collaborator Guest admission, open and knock policies, durable
  rotation controls, browser and React Native clients, and SFU or RealtimeKit
  media grants.

### Changed

- Rebuilt the dashboard sidebar on a shadcn-style primitive: a chalkboard-dark
  panel with a collapsible icon rail, tooltips, a keyboard toggle, persisted
  state, and a drawer on small screens.
- Restored the React SDK’s pre-redesign Entrance and Space layouts as the
  Classic skin, and rebuilt the Chalk Entrance as a balanced responsive split
  between the camera preview and entry form.
- Made the local API gate own its isolated migrated PostgreSQL database, expose
  every integration-test database alias, run independent checks in parallel,
  avoid duplicate vet work in `go test`, and overlap PostgreSQL preparation
  with database-free checks.
- Made detached local web releases reuse the main checkout's Turbo cache while
  keeping web build inputs and the exact release SHA in the cache key.
- Moved public Space creation, admission, credential refresh, leave, and timed
  auto-Space archival into the API, so every canonical invite resolves an exact
  Tenant and Space before account or Guest identity is selected.
- Removed the unfinished standalone API performance harness. A replacement can
  return when it has stable workload, latency, and regression contracts.

### Fixed

- Fixed Episode Debugger live evidence reconnect loops by replacing oversized
  streamed snapshots with compact refill directives and bounding every SSE data
  line to the browser decoder limit.
- Fixed the dependency vulnerability gate under macOS's system Bash so its
  lockfile discovery no longer fails inside nested null-delimited reads.
- Fixed first join for newly created Spaces whose Tenant has no custom
  MediaPlane configuration, and added bounded resolver traces, metrics, and
  structured logs for the selected configuration source.
- Fixed the sidebar navigation labels, which the chalk reset drew over the
  utility classes that were meant to colour them, leaving them barely legible
  on the dark panel.
- Fixed the tenant switcher, which threw when it labelled its group of Tenants
  outside a menu group.
- Fixed chalk popups reading the theme once when they opened, so a menu, a
  tooltip, or a toast no longer keeps the old palette after the theme changes
  underneath it.
- Restored the landing hero's anonymous Space entry so its primary action opens
  the `/space` Entrance without Account authentication.
- Serialized web releases across SHAs, added guarded stale-lock recovery, and
  made manifest component ordering match runtime validation.
- Fixed the web release preflight, which read the pinned Wrangler version from
  the workspace before installing it and so failed on every fresh checkout.
- Fixed chat attachment reservation against the Space-scoped stream schema and
  corrected cleanup fixtures so historical Whiteboard scenes do not violate
  the one-current-scene constraint.
- Fixed named Dashboard joins so broker invite capabilities cannot silently
  connect Participants to a different Space, and ensured every Episode's
  authoritative start time, webhook Event, history row, and Episode Diagnostics
  root commit together.
- Stabilized the landing hero headline, removed decorative eyebrow labels from
  the primary product surfaces, and made the local SVGL marks valid standalone
  browser assets.
- Rebuilt the Dashboard and Episode Debugger into responsive, keyboard-friendly
  product surfaces with dependable navigation, readable tables and dialogs,
  complete-row affordances, and accessible mobile controls.
- Fixed Dashboard Space and Episode navigation so active Spaces are directly
  openable, Episode history links back to its Space, duplicate Space names show
  their slug, and empty diagnostic references no longer claim healthy evidence.
- Fixed server SDK AccessGrants dropping the optional diagnostics credential,
  which prevented browser Episode evidence from being captured.
- Fixed the hosted Episode Debugger so canonical diagnostic snapshots load
  directly after an alternate Episode reference resolves, including Episodes
  whose empty projections serialize required arrays.
- Fixed browser Sync startup recovery so a healthy connection is not replaced by
  stale queued snapshots, restored the Space Entrance, expanded the live Space
  across its host viewport, and made creator cleanup survive page unloads.
- Fixed the live Space diagnostics action so embedding apps can open the current
  Episode in the gated Episode Debugger on React and React Native.
- Fixed the guarded npm publish workflow for pnpm 10 and made release dispatches
  target `Q9Labs/chalk` explicitly.

## [4.1.0] - 2026-08-16

### Added

- Added `spaces.get`, `spaces.list`, `spaces.archive`, and `spaces.restore` to the
  `@q9labsai/chalk-client` server SDK, with `archived` and `archived_at` on the
  returned Space.
- Added sidebar and menu primitives to `@q9labsai/chalk-ui`.

### Changed

- Let a `getAccess` callback return the server-minted grant unchanged as the
  `Response` that carries it or as its decoded JSON (`AccessGrantSource`). The
  client validates the grant and fails the join with `Access was rejected`, so
  applications proxying their own join endpoint no longer need a cast.
- Refreshed the TypeScript SDK and API dependencies to their current releases.

### Fixed

- Fixed visitor Space access refresh so the browser forwards media proof to the
  broker. Proof-less renewals made the broker replace the media connection,
  which the client rejected at the first refresh window as an invalid grant.
- Fixed Dashboard Space access refresh so scheduled renewal preserves current
  media proof and rejected credentials recover with a replacement connection.
- Accepted PostgreSQL-formatted UUID values in the generated client schemas and
  preserved Episode conflict and upstream statuses in the generated HTTP API.

## [4.0.1] - 2026-08-09

### Fixed

- Hardened the Metro image-size dependency against the upstream-unfixed
  zero-length parser loops and added ESM/CJS regression coverage.

## [4.0.0] - 2026-08-08

> Recording and transcription hosted infrastructure is intentionally excluded
> from this release. Those hosted services are not part of 4.0.0.

### Added

- Added the public `@q9labsai/diagnostics-contracts@0.1.0` package for shared,
  versioned Episode Diagnostics validators, schemas, and fixtures. Publish it
  before `@q9labsai/chalk-client`, then publish `@q9labsai/chalk-react`; this
  manual order keeps the client's public runtime dependency resolvable.

- Added six labeled Home and Entrance mobile inspiration studies, including cardless, illustrated, bottom-sheet, and preview-first directions.

- Added a development-only, URL-addressable SDK state gallery for the Entrance and Space, including loading, waiting, empty, warning, retry, confirmation, timeout, failure, recovery, and ended states built from production React SDK components.

- Added a development-only, deep-linkable React Native mobile gallery built
  from canonical `<Entrance />` and `<Chalk />` fixtures over a local
  deterministic `SpaceClient`/`SpaceSnapshot`, with app-owned `PreviewStatus`;
  its permission-free, network-free Entrance and Space states expose only
  supported native knobs with lifecycle surface parity.

- Added a web `JoinFailedScreen` with retry and Entrance actions, plus an explicit zero-Participant state for `ParticipantGrid` across desktop and mobile layouts.

- Added the first fixture-backed Chalk dashboard slice in `apps/web`, with a responsive general-product shell, Home and Spaces routes, the New Space dialog, and routed foundations for Episodes, Artifacts, People, Developer, Activity, Tenant settings, and Account.

- Added the dashboard Account/Tenant foundation: self-scoped Tenant discovery, atomic idempotent owner onboarding, a hardened same-origin account boundary, sign-in and sign-up, resumable Tenant selection, Account and Tenant reads, generated client contracts, trace proof, and public boundary monitoring.

- Added an account- and Tenant-scoped Episode Diagnostics debugger for
  localhost and staging, with bounded SDK, Sync, and API evidence; redacted
  snapshots, projections, streams, and exports; web and CLI inspection tools;
  W3C journey correlation; and a safe capacity harness. Hosted enablement and
  deployment remain manual.

- Added the framework-neutral `SpaceClient` with one stable `SpaceSnapshot`
  store, typed events, opaque `AccessGrant` refresh, and namespaced media,
  chat, Participant, reaction, and whiteboard controllers.
- Added identical React and React Native bindings built around `<Chalk />`,
  `<Entrance />`, `<ChalkProvider>`, the closed nine-hook surface, capability-
  driven controls, lifecycle recovery, settings, layouts, and closed theme
  tokens.
- Added `@q9labsai/chalk-react-native/client` for advanced native
  `SpaceClient` construction with custom API and Sync endpoints.
- Added the Episode broker, managed-Episode runtime assets, and recorder
  transition guards. Deployment and hosted cutovers remain manual.
- Added end-to-end W3C journey propagation from the SDK Sync hello through every
  Sync server frame, plus the durable `sync.episode.event.committed` signal
  emitted after the Episode command and event are committed.
- Added credential- and PII-safe telemetry restoration and export. Persisted
  events are sanitized before requeue, re-persistence, and export while bounded
  journey metadata remains available for diagnosis.

### Changed

- Redesigned the React Native mobile experience around the Chalk Light system, with first-run onboarding, a new Spaces home, a responsive Entrance, polished live Space controls and progressive sheets, reduced-motion-aware transitions, and the current gradient Chalk launcher icon.

- Refined the React Native Home with illustrated cardless creation and history states plus a Create Space bottom sheet, increased the Entrance preview and safe-area spacing, and added all 15 React SDK palettes and three material textures as native appearance controls.

- Tightened the React Native Space and Entrance headers, removed the redundant Secure badge, softened the Participant count, and made every Space sheet cover the persistent control dock through the device safe area.

- Added independently composable palette and texture options to the React `SpaceView` and `<Chalk />`, including seven paired light and dark color families plus clean, paper, and slate materials. Appearance settings now switch the active surface immediately, and the SDK preview opens directly to that surface for visual comparison.

- Reworked the platform around durable Spaces, bounded Episodes, and
  per-Episode Participants across the database, API, Sync wire, SDKs, apps, and
  infrastructure.
- Replaced built-in authority roles with customer-defined Roles and one closed
  Capability vocabulary. UI authorization now derives only from Participant
  capabilities.
- Moved client access internals under `access` and lifecycle coordination under
  `connection`; the retired client lifecycle namespace and phase mirrors are
  gone.
- Moved the client media-plane interface into a neutral contract shared by Sync
  and provider adapters.
- Moved the first-party web and mobile entry flow to `/space`, app-owned
  identity arrival, opaque access grants, and canonical Participant-credential
  cleanup.
- Squashed the unreleased control-plane database history into a clean
  Space/Episode baseline and aligned generated contracts with it.
- Consolidated reusable React primitives under `@q9labsai/chalk-ui` while
  keeping the public SDK subpath and shared visual language aligned with the
  paper, cool-neutral, watercolor, and chalk-stick design language.
- Renamed observability-facing webhook, provider, and uptime vocabulary to the
  canonical Space/Episode/Participant and connection terms, and isolated the
  observability E2E stack with unique resources, dynamic ports, durable-event
  checks, and task-owned cleanup. Hosted dashboard, provider-rule, and uptime
  consumer cutovers remain manual; this entry does not imply a deployment.

### Breaking

- Replaced `ChalkSession` and `ParticipantAccess` with `SpaceClient` and opaque
  `AccessGrant`; feature commands now live under the canonical namespaced
  controllers.
- Replaced `VideoConference`, `ConferenceView`, and `PreJoinScreen` with
  `<Chalk />`, `SpaceView`, and `<Entrance />`. Legacy exports, props, hooks,
  compatibility aliases, and role booleans were removed.
- Renamed Go, OpenAPI, webhook, Sync, Whiteboard, route, event, schema, broker,
  and runtime vocabulary to Space, Episode, Participant, `EpisodeLease`, and
  `LeaseStore`. Compatibility fallbacks for the unreleased vocabulary were
  removed.
- Renamed the server SDK namespaces to `spaces` and `episodes`, with canonical
  Participant identifiers and generations.
- Replaced the broker's legacy routes, cookie, bindings, environment keys, and
  worker identity with `/participant-credentials`, `/access-grants`,
  `EPISODE_LEASES`, `CHALK_EPISODE_DEADLINE_SECONDS`, and
  `chalk-episode-broker`. Hosted rollout remains a manual cutover.

### Removed

- Removed built-in host/cohost authority, host-exit policy, and role-name-based
  UI decisions.
- Removed app-local mock collaboration flows and standalone demo behavior that
  duplicated SDK-owned lifecycle, chat, media, or whiteboard state.
