# Design System: Chalk

Design intent and product judgment live here. Token values, measurements, strings, keyframes and component anatomy belong to the shared styles and components that implement them; do not copy those facts back into this document.

## 1. Visual theme and atmosphere

Chalk is calm, dark, warm and tactile. The call should feel like a small room built for attention, not a control panel. These rules decide conflicts:

1. The call has two themes only: dark first, light as a real counterpart rather than an inversion afterthought.
2. Color carries state sparingly. Red means leave or off; positive, warning and danger mean one thing everywhere.
3. Surfaces recede. People, shared content and the next action carry contrast.
4. Depth is spatial, not decorative. Raised elements exist because they are above the stage.
5. Motion confirms a change or preserves orientation; it never entertains while someone is trying to speak.
6. The interface disappears in use. After a short period without pointer movement, the header and dock fade back to the call; they return immediately on input.

Tiles lift subtly under direct interaction. Recordings keep the dark call's colors so exported media belongs to the same room regardless of the viewer's theme.

## 2. Color roles

Use shared semantic tokens, never nearby hex copies. The call palette is the product palette; marketing, docs and the dashboard adapt it rather than inventing a second visual language.

Contrast is a product requirement, not a taste: ordinary text reaches WCAG 2.2 AA against the surfaces it can occupy, and non-text state indicators meet the applicable non-text contrast ratio. A token pair that cannot meet its required ratio is a bug in the token or in the component using it.

Identity colors distinguish people without becoming their status. File-type colors are recognition aids, not decoration. Fixed colors are reserved for cases that must not flip with theme, such as scrims and overlays over media.

## 3. Typography

The interface uses the shared product typefaces and scale. Text is role-neutral, short and specific. Arabic, Hebrew and other bidirectional names and messages keep their own direction with `dir="auto"`; mixed UI chrome stays in the interface direction.

Numbers that compare, count down or measure use tabular figures so they do not move while changing. Monospace is for codes, diagnostics and values a person may compare character by character, not for general prose.

Copy names the user's next action and the state the product can prove. Do not write copy for a state the product cannot distinguish.

## 4. Component judgment

### Header and dock

The header tells people where they are and what needs attention; the dock holds the actions of participation. A weak connection is visible without becoming an alarm. The people control shows presence compactly and keeps the count readable. Recording state uses the product's plain `Rec` language.

The dock order is stable because muscle memory matters in a live call. Primary media actions stay central and large; destructive or call-ending actions stay separated. Split pills join an action with its closely related chooser only when the relationship is obvious. Reactions and share-source choices live in small menus that do not reorder the dock itself. Phone layouts preserve the same ordering logic while using the thumb zone.

### Person tiles

A tile is a person first: avatar or video, name, then only the state a remote person needs. Identity color, speaking indication, device state and signal quality have separate jobs and must not collapse into one ambiguous color. Avatars remain large enough to read as people, including when video is off.

Shared screens are content with an owner, not a second participant. Connecting, paused and degraded states explain what the viewer can do next. Do not blame the viewer for a permission or capture failure owned by another device or the operating system.

### Panels, chat and attachments

Panels are cards above the stage. Their sections follow the order in which a host thinks: who is present, who is waiting, then controls. Search appears only when the list is long enough to need it.

Chat is lightweight accompaniment to the call. Bubbles group authorship without hiding time or failure, and the composer keeps attachment and send behavior obvious. Attachments are bounded in count, size and type; expiry is a real product state and must be explained in the words the shipped component actually uses.

### Menus, popovers and notices

Device menus are for choosing and verifying a device. A preview is private by default, mirror control is explicit, and speaker testing does not send anything to the call.

The call-details popover is the host's compact control surface. Copy-link is always available; host controls appear only with their authority. Reporting a problem stays close because people report while the bad call is still live.

Copy controls acknowledge success immediately and then return to their resting state. Toasts are for transient facts, not decisions. They stack within a small bound, do not cover primary controls, and persistent problems use a surface that stays until resolved.

### Empty, waiting and status states

Being alone at the start is an invitation state, not an error. Waiting states distinguish asking, waiting, denied, expired and unavailable; blur and veils communicate separation without pretending the person is already in the call.

Status pages are the end of a call story. They say plainly whether the person left, the Episode ended, the Space is full, another tab took over, or joining failed, and they offer the next useful action.

### Board

The board is a shared surface inside the same visual room. Paper-like modes serve different kinds of thinking, but tools, cursors and follow behavior remain consistent across them. Cursors are expressive because presence matters; they remain smooth without turning every network update into motion.

Follow mode is an explicit social contract: following someone means seeing their viewport, and taking control means leaving follow. Sticky notes, zoom and keyboard control preserve orientation. Reduced motion removes nonessential cursor and board animation without removing legibility.

### Site and dashboard

The marketing site, docs and dashboard are quieter than the call but share its material. Navigation stays out of the way, loading frames reserve real layout, errors offer recovery, and settings confirm persistence. Search is central when content is large enough to need it.

## 5. Layout

Use the shared spacing grid and token scale. New raw spacing, radius or type values need a reason and belong behind the same scale mechanism as existing values.

The stage is justified around people and shared content, not around a fixed video grid. Tiles keep legible minimums, preserve aspect, and leave panels as part of the layout rather than overlapping the action by default. Wide layouts use available space without making a small group feel lost.

Phone layout is a first-class layout, not a shrunk desktop: stage margins, the floating self view, participant strip, sheet radius, handle, drag threshold and snap behavior all serve one-handed use. A dragged sheet commits only when the gesture shows intent; otherwise it returns without losing state.

## 6. Motion and sound

Motion preserves object constancy. Animate transform and opacity where possible; do not animate layout properties that force the compositor back into layout. Each recurring motion role uses the shared motion token for that role rather than a nearby raw timing.

Reduced motion is a user preference, not a lesser product. Essential state remains visible while decorative interpolation, parallax, shimmer and loops disappear. Only indicators of continuing activity may loop, and only when they communicate work still happening.

Sound is sparse and social: join, leave, reaction, raised hand and a small number of attention events. It unlocks through a user gesture, uses synthesized Web Audio rather than shipped media files, and is controlled by the Sounds preference. Sound never replaces visible state.

## 7. Performance

The call UI does not use `backdrop-filter`; static blurs are baked or otherwise bounded. The stage moves through compositor-friendly transforms, pointer work is throttled to animation frames, and large lists or boards avoid work proportional to offscreen content.

Performance is part of design. A beautiful state that costs frames in a live call is the wrong design.

## 8. Accessibility and product language

Meet WCAG 2.2 AA. Touch targets are large enough for touch, with the phone dock sized for thumbs. Never communicate state by color alone. Every interactive element needs a visible focus state and an accessible name that describes its action.

Use Chalk product language exactly: Space and Episode are product concepts, but the call UI speaks in the plain words a participant needs. Do not use em dashes in interface copy. Keep destructive confirmation specific about what will happen.

## 9. Implementation and process

Shared tokens live in the shared UI package; product components consume them. Legacy token paths remain only for compatibility and should not gain new use.

Refine one existing flow at a time. Prefer deleting a special case to adding another surface. When a design rule becomes precise and cheap to check, move it from prose into the Gate and delete the copy that merely restates the implementation.
