# Changelog

## 6.7.0

- Someone who leaves the browser's microphone and camera prompt open is already in the call. The "Choose Allow above" hint stays until they answer, but the page dims only for its first 4 seconds, so the call can be seen (#2126).
- A device without a network says "You're offline" while it joins, instead of "Joining…" (#2197).
- When the Board, a shared file or the drawing layer cannot load, the call stays up and a notice in its place offers **Refresh**. Before, a missing file view or drawing layer took the whole call view down, and the Board's notice asked people to rejoin, which could not help (#2198, #2211).
- On a phone, tapping **Turn sound on** no longer opens the Pin sheet of the tile underneath, and `<PreJoin />`'s name field is 16 px, below which iOS Safari zooms the page and stays zoomed (#2189).
- The Record control says "Starting recording…" and takes no clicks until the recording really runs. For an automatic recording that waits for the first microphone, camera or screen, it says that instead (#2147).
- The recordings panel says "Nothing recorded" for a call in which nobody turned on a microphone, camera or screen, and for one that ended before its recording could start, instead of calling it failed (#2120, #2147).

## 6.6.9

- A tile and the people list say "reconnecting" only when Sync lost the person and no packets arrive from them, so a person whose voice still comes through is not shown as reconnecting (#2107).

## 6.6.8

- "The mark could not be applied." goes away when a later mark is accepted, on a shared screen or a file. One failed mark, such as one lost in a short reconnect, left it up until undo, redo, clear or a page turn while every later mark went through. `ScreenAnnotationLayer`'s `input` takes an optional `onCommandAccepted` for this (#2104).

## 6.6.6

- On a file, other people's pens show their first name while they hover or write, as cursors do on the Board, so the presenter can see who is writing where. The name goes a second after they stop and never stays on a finished mark; your own pen shows no name. A shared screen still names only a laser pointer (#2094).

## 6.6.5

- Marks on a shared screen or a file no longer carry their author's name, so a page of handwriting stays readable now that marks stay. A pen shows no name while it draws; only a laser pointer shows whose it is. `ScreenAnnotationLayer`'s `viewerId` is deprecated and ignored (#2090).
- `<PreJoin />` is the camera and microphone check that chalkmeet.com shows before a call, now exported for any app: a mirrored preview with mic and camera toggles and a live level meter, device pickers with a speaker test, the ask and blocked permission cards, who is already in the call, and phone and desktop layouts in both themes. Pass `displayName` without `onDisplayNameChange` when your app already knows who is joining and the name field stays hidden. Pass `theme` to give the step its own root. Render the call as its child, `<PreJoin>{(join) => <Chalk defaults={join} displayName={join.displayName} … />}</PreJoin>`, and the step hands over the chosen devices with its preview already stopped. `<PreJoinStep />` is the same step without the themed root and hand-over, for pages that set the theme and run the join themselves; chalkmeet.com uses it. Apps that never import either download none of it (#2083).
- In Chromium, a call sound note that starts after another no longer begins at 440 Hz for its first few milliseconds (#2057).

## 6.6.4

- The Text tool on a shared screen takes typing again. Its box sat in the ink layer, which lets clicks through to the share, so a click into the box or on **Add text** reached the layer instead and took the cursor out of the box. The box now opens beside the click, keeps its own clicks and focus, and has proper Cancel and Add text buttons; a click elsewhere moves it and keeps the text (#2065).
- Marks stay by default on a shared screen, as they already did on the Board and on files. **Marks fade** in More still turns fading on (#2065).
- **Allow other tabs** in the call menu shows the allowance a host opens and counts it down, even for an owner, whom Focus doesn't track. A chosen duration stays busy until the allowance shows as on, and the duration buttons are compact pills like the rest of the menu (#2056).
- The call menu shows the **Session ID** as its own row with one-click copy, so nobody has to open Connection to find it. **Copy diagnostics** still includes it (#2056).
- The call menu no longer jumps beside its button when Connection opens on a short window; it stays below the button and scrolls (#2056).

## 6.6.3

- In Chrome and Edge, a live call floats in a small window when the person switches tabs and tucks back in when they return. A header button pops it out by hand, and "Pop out when I switch tabs" in the call menu turns the automatic pop-out off; the choice is kept in this browser. Browsers that cannot float a page show no button (#2061).
- `<Chalk screenAnnotation>` documents that a wrapped `client` needs `adoptAnnotation` from `@q9labsai/chalk-client` (#2063).

## 6.6.2

- Screen-share marks for the sharer: on a browser tab share the sharer can draw too, with the same tools as viewers in their share header. While someone draws on a window or screen share, the sharer's header says who and offers **See marks**, which opens the marks window (or Chalk Helper on a whole screen); with neither available it says to share a tab. The Share button now opens the browser's picker on tabs, with the tab's sound, until the person picks another source (#2053).

## 6.6.1

- A blocked microphone or camera card stays up while the device is blocked: it has no Close on a desktop, doesn't take focus from the chat box, and isn't dismissed by typing, Escape or a click elsewhere. One card shows at a time: when a join refuses both devices, the microphone's goes in front, and a device's button brings its card forward. The card steps aside while a dock menu is open. On a phone, the sheet still closes and reopens from the device's button (#2049).

## 6.6.0

- A presented file goes on the Board, with an **Add a file** tool on the Board's tool island; the Share menu no longer offers "Present a file" (#2012).
- Calls start muted with the camera off: `<Chalk>` `defaults` and `usePreJoinDevices` default both devices to off, and the pre-join step remembers only the chosen devices, not whether they were on (#1996). A browser permission granted while a device card is open now only closes the card; the device stays off until the person turns it on, so one grant no longer unmutes every open tab.
- A blocked microphone or camera card that opened at join no longer reopens every second, so it stays closed once closed and no longer takes focus from the chat box while someone types (#2047).

## 6.5.0

- A call that has to wait for room to start shows a calm waiting state instead of a refusal (#1971). Presented Documents can be drawn on (#1818).

## 6.4.0

- The package declares Apache-2.0 and ships the Chalk NOTICE file. There are no API changes (#1808).

## 6.3.0

- A refused or busy microphone, camera or screen share now gets steps for the person's own platform: iPhone Safari (aA > Website Settings), Chrome on iPhone (iPhone Settings), Android Chrome, macOS Safari and Chrome (System Settings, then reopen the browser), and Windows. Try again appears only where one more attempt can work, and a retry that fails says so. A camera or microphone the browser can no longer find gets its own card with Choose another and Use default, and a closed screen picker says what to do.
- The card opens once when a join goes ahead without a device the browser refused, instead of leaving a badge and a notice with no steps.
- The device-access card no longer retries a blocked microphone or camera when the window regains focus. A system setting that changed is retried from the card's button, and a browser permission that changed is still retried by itself.

## 6.1.0

- Show each participant's device: a bottom-right badge on tiles for phones, tablets and foldables, and the device under every name in the People panel.
- Offer temporary and kept ink on a live screen share when Sync enables annotation. Sharers can move the controls, manage marks, open an annotated Picture-in-Picture preview, or pair Chalk Helper where supported.
- Say "Something on our side failed" instead of "Your network may block calls" when Chalk's media signalling refuses a join with a non-retryable 4xx.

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

### board-frame-clock

Keep Follow active when Bring everyone moves to a wider board view, without a brief zoom overshoot at the start of the animation.

### board-stage-motion

Keep the live whiteboard free of stage translation and scaling animations so
switching between a participant and the board preserves the full canvas and
accurate drawing coordinates. Other stage tiles keep their existing motion.

### brand-single-chalk-mark

Replace the retired colourful four-stick logo with the monochrome single chalk stick and dust in the distributed SVG assets and React Logo variants. Preserve existing asset filenames and component props. The React Logo now takes its default colour from the surrounding text colour.

### follow-view-owner

Converge Follow views on one Episode owner, recover from its canonical snapshot,
and preserve real camera moves during recovery and tab switches. Zoom controls
and keyboard moves now consistently leave Follow and lead the person's view.

Keep all 500 active people's views using internal schema-generated limits in the client and React caches. The client's public bounds, event unions and decoded-frame unions are unchanged. The client now exports `ChalkWhiteboardViewVersions`, which the React SDK uses to order view moves, and whiteboard view events now carry `ownerId`, `ownerSequence` and `originEpoch`, so both releases are minor.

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

### sync-connect-diagnostics

Report Sync connection failures with the existing `connection.sync_hello_timeout` code without adding values to the public `ErrorCode` union. Add the current attempt's safe diagnostics to client errors, telemetry, and the call failure reference: opening/hello stage, close code and bounded reason, whether the socket opened, and elapsed time. Earlier attempts remain in the diagnostic history. Browsers do not expose DNS, TCP, or TLS progress. Unrecognized peer reasons are redacted. This is a compatible patch for the next client and React releases; released 5.1.0 files are unchanged.

## 5.1.0

- Add optional `CallLimbo.className` for the message card, so a host can size the card around a form.
- Route private camera previews through the SDK so granting permission refreshes the camera menu. Standalone `DevicePopover` and `ControlBarSurface` consumers can supply `captureCameraPreview`.
- Preview the chosen camera privately when the call camera is off; while it is active, preview the published call track rather than an unpublished device selection.
- Keep keyboard-shortcut dialog content fixed while opening and closing. Report a problem remains unchanged and appears only when a host supplies `onReportProblem`.
- Add optional `ChalkMenu.onOpenChange` for hosts that need to coordinate menu and dialog visibility.
- Show stage-specific failed-entry guidance with a public error-code reference. Keep recoverable device capture warnings in the live call.
- The call board now shows Chalk's own controls instead of the stock Excalidraw ones, with Follow and Bring everyone. `Stage` adds optional `followingId`, `onFollowChange` and `clickAction` (`"pin"` or `"follow"`); `SpaceStage` adds `colorScheme` and `onCloseBoard`; `SpaceView` shares and follows board views through the client's `sendView`.
- Keep Follow, Clear and Undo on the board scene where they started, so a scene change cannot restore or follow into another scene. Redo brings back undone text, and small drawings open at 100% zoom at most.
- Label screen shares of unknown surfaces plainly instead of guessing what is being shared.
- Lift call notices clear of an open reaction tray, so the tray and the notices stay readable together.
- Keep chat messages still while the clock ticks instead of re-rendering and jumping the scroll position.
- Show recovery notices without blocking the call, keep chat readable, and disable reaction sending and media enable controls until Sync is live. Local mute, private camera preview, device menus, and hand controls stay available.
- Omit the reference when the host has no known error code instead of inventing an internal-error reference.

## 5.0.0

- Keep chat history available to observers and custom read-only roles; gate the composer, attachments, and message reactions on `sendChat`.
- Use `endEpisode` authority for Host badges and host-transfer notices, including `owner` and custom roles. Add `ParticipantListParticipant.isHost` for presentation-only lists.
- Play a short, quiet synthesized reaction sound while Sounds is enabled.
- Restore local ownership, capture details, and Stop/Change actions in the connected `ScreenShareView`.
- Avoid stopping already-ended screen capture tracks again when publication fails.
- Remove the unused `ToastStack.position` prop; call toasts use the responsive position defined by the call layout.

- Remove `LeaveDialog`, `PreviewEpisodeEnded`, and `PreviewStatus` from the `/preview` entry point.
- Change `ControlBar.onCommandError` from a message string callback to `(failure: ClientFailure | null, source?: MediaSource) => void`.
- Require `ChalkMenu.trigger` and `ChalkMenu.children`; remove its forwarded div ref, `tone`, and inherited HTML attributes other than `className`.
- Require `ChalkMenuItem.children`; remove its forwarded div ref, `tone`, and inherited HTML attributes. Its `onClick` callback no longer receives a DOM event.
- Remove `ToastStack.participantColorSeed` and `participantGradientPreference`; make its `toasts` array and `Toast` fields readonly, and widen `Toast.message` from `string` to `ReactNode`.
- Remove `ScreenShareView.onStopShare`; `ScreenShareViewProps` now contains only `className`.
- Remove `features.settings`, `settingsDialog`, and `onOpenSettings` from the call view contracts, and remove `"settings"` from the `/preview` `SpacePanel` type.
- Remove the props types for `ChalkCheckbox`, `ChalkControlGroup`, `ChalkRadio`, `ChalkSelect`, `ChalkSlider`, and `ChalkTooltipPanel` along with their components.
- Require `primary` in the render contexts passed to `Stage.renderParticipant` and `Stage.renderContentTile`.
- Require the new `ChalkThemeTokens` fields: `raised`, `hover`, `pressed`, `lineStrong`, `dangerHover`, `dangerPressed`, `dangerText`, `warning`, `tile`, `popover`, `textStrong`, `softText`, `wash`, `washStrong`, `overlay`, `overlayStrong`, `overlayHover`, `onOverlay`, `overlayWarning`, `overlayDanger`, and `scrim`. `ChalkTheme.tokens` remains partial.
- Replace the `/ui` `DEFAULT_QUICK_REACTIONS` tuple's final `😢`, `🎉` entries with `🎉`, `👏`; update consumers of its inferred literal types.
- Add `"reactToMessage"` to `/preview` `PreviewClientCommand`; exhaustive command handlers must handle the new variant.
- Persist the local self-view mirror preference across reloads and share it between camera previews and local participant tiles. Add controlled `ControlBar.mirrored` / `onMirrorChange` props; `ParticipantTile.mirror` still overrides the preference. Photo viewer downloads now save the original filename without opening a tab, while previews remain inline.

- Replace stage paging with justified Grid rows and a +N People tile; make shared screens double-width and Spotlight content-aware. Add participant hand-order, share-audio, share-aspect and share-state presentation fields. Preserve keyed video elements through 220 ms transform-only layout moves and add the two-person phone picture-in-picture.
- Unify screen and person tile chrome; show speaking rings, bold Facehash avatars, weak signal bars, local share previews and share controls. `Stage` accepts `onOverflowClick`, and content render contexts identify the primary tile.

- Replace phone device choices with Flip camera when two or more cameras are available; audio stays with the operating system.

- Make the desktop layout control a direct Spotlight/Grid toggle. Let `ChalkMenuItem.closeOnClick` keep device choices open, and `ChalkSheet.accessibleLabel` retain a stable accessible name while showing the call name.

- Add call-link QR sharing, diagnostics copy, keyboard shortcuts, and optional `Chalk`/`SpaceView` `shareUrl` and `onReportProblem` callbacks. Rebuild the call dock with device and screen-source split controls, tab-audio capture, and phone More actions.
- Add optional diagnostics, people, connection-warning and shortcut inputs to `SpaceHeader`; `ChalkPopover.tooltip` composes a tooltip with its trigger. Call reaction pickers accept raised-hand state and its action.
- Rebuild the call card with People and Chat tabs, message reactions, attachment previews and a dark photo viewer.
- Unify call status pages, add optional report/terminal-state integration, a share-ready card, recorded joining consent and accessible call-event toasts.

- Publish and play shared tab audio separately from microphones, with share-audio state and coupled screen-share lifecycle.

- Keep layout changes interactive when `layout` is supplied without `onLayoutChange`; the prop initializes local state in that case. A paired prop and handler remain controlled. Add Spotlight/Grid to the phone dock's More sheet.

- Default calls to Dark; `ChalkColorScheme` is now `"light" | "dark"`. Add `Chalk.onColorSchemeChange` and `SpaceView.onColorSchemeChange` for controlled appearance.
- Replace the call theme tokens with role-based mockup palettes, and share the inset-card frame with recordings.
- Rebuild call buttons, menus, popovers, tooltips, switches, segmented controls, copy feedback, focus-trapped sheets and toasts. Remove the unused `ChalkCheckbox`, `ChalkControlGroup`, `ChalkRadio`, `ChalkSelect`, `ChalkSlider`, and `ChalkTooltipPanel` exports. `ChalkMenu` now accepts a trigger; its items accept checked state.
- Add `captureFlip` for transform-only, reduced-motion-aware moves that preserve the mounted element.
- Use synthesized call sounds with a persistent Sounds switch; remove the unused Sonner `toast` re-export from the toast stack.

- Expose per-message reactions, count, participant IDs, `isMine`, and `react(input)` from `useChat()`; export the shared 24-emoji set and reaction types.

- Add `useScreenShare()` and screen source hint/capture types, without changing UI.

- Remove unused icon wrappers: `ArrowLeft02Icon`, `ArrowUp01Icon`, `Calendar01Icon`, `Mail01Icon`, `PictureInPictureIcon`, `ZoomInIcon`, `ZoomOutIcon`, `Link01Icon`, `MoreHorizontalIcon`, `Settings01Icon`, `SparklesIcon`, `UserAdd01Icon`.

- Fold Classic implementations into plain component names; remove Classic-prefixed modules and symbols.
- Remove SettingsDialog, SettingsPanel, DeviceSelector, NoiseSuppressionToggle, and their props, types, and lazy exports.
- Remove SpaceInfoDialog, its opener, `features.info`, `infoDialog`, and `spaceDescription`.
- Remove the header Invite button, InviteDialog, and `inviteDialog` / `inviteLink` props.
- Remove React Entrance, its types and preview fixture, and the `entrance` prop; Chalk joins directly through CallLimbo.
- Remove the header logo and `logoUrl` from Chalk, SpaceView, and SpaceHeader.
- Remove the unused dock `position`, `placement`, `showLabels`, and `duration` props.
- Remove the inline dock layout and unused PiP, More, settings, info, transcription, and thumbs-up control values and callbacks.
- Remove screen-share thumbnails, zoom, and rotation, including `showThumbnails`, `thumbnailPosition`, and `enableZoom`.
- Remove the unreachable TranscriptPanel drawer, behavior, lazy exports, and `SpacePanel` transcript value.
- Remove unused CaptionLine, TranscriptLine, ConnectionQuality, TourTooltip, TourHighlight, WhatsNewTrigger, and ReleaseBadge atoms and their props.
- Remove the offline-actions decision dialog and stored policy setting; queued actions send automatically on reconnection.

- Add shared call limbo for joining and reconnection. Connection recovery now blurs the call after a two-second grace instead of escalating to a modal.
- Remove the `presentation` layout. Spotlight prioritizes shared content; Grid preserves the selected layout and renders the real board.
