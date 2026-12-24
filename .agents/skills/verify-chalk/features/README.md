# Chalk verification map

This directory is the maintained source for verifying the user-facing behavior of the Chalk web app. Read the index before you drive the app, then use the matching feature file as the recipe.

## Baseline preconditions

- The shared harness for the two-person journeys is `.agents/skills/verify-chalk/scripts/journey.mjs`: the host starts a call from `/space/` and the guest opens the host's link.
- Launch with `pnpm dev` as described in [SKILL.md](../SKILL.md) and require `pnpm dev:doctor` to report `"ok": true`.
- The seed has one tenant and one Space with the `chalk_sfu` media plane and an enabled public invite (`invite.path` in .private/chalk-dev/seed.json). The user is a guest: arrive through the invite, type a name, join.
- Give each participant its own browser context and fake camera and microphone fixture number from `scripts/web-proof/media.mjs` (`webMediaFixture(<n>)` as a context init script).

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Prefer ARIA roles and accessible names over CSS selectors or DOM position. Use `exact: true` on names.
- Stage controls hide until you hover the region named `Space stage`. Hover it before every control click.
- Treat quoted names as literal. `Video tile for <name>` is the accessible name of a participant's tile.

## Proof and skip reporting

- Video proof means the decoded frame count of the remote tile increases between two reads at least three seconds apart.
- Mutation proof includes a second view: read the Episode's attendance from the API with the system token from the seed.
- Record the feature ID and entry point with every artifact in result.json.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`.

## Features

- [Join a call by invite](./join-call.md) covers arriving through the invite link, the entrance screen, publishing and receiving video through the SFU, attendance and leaving. Proven by `.agents/skills/verify-chalk/scripts/join-call.mjs`. `.agents/skills/verify-chalk/scripts/open-prompt.mjs` proves a join does not wait for the browser's microphone and camera prompt.
- [Call controls](./call-controls.md) covers microphone, camera, leave and rejoin on the stage. `.agents/skills/verify-chalk/scripts/two-person-media.mjs` proves two people see and hear each other, `.agents/skills/verify-chalk/scripts/knock-admit.mjs` proves the waiting room, and `.agents/skills/verify-chalk/scripts/start-call.mjs` proves Start call, the starter's Rejoin and ending the call for everyone.
- [Whiteboard](./whiteboard.md) covers opening the board in a call, drawing and fitting to content. `.agents/skills/verify-chalk/scripts/board-draw.mjs` proves open, draw, sync and clear; zoom and fit are covered only by `tests/board.e2e.ts`.
- Call length (no feature file) is proven by `.agents/skills/verify-chalk/scripts/call-length.mjs`: a signed-in person's calls from the site nav and the dashboard share the account length policy, warn before the limit, extend, and say why they ended.
- [Start a Space as a guest](./start-space.md) covers the `/space/` entry that creates a new Space without an account.
- [Call state previews](./call-states.md) covers the `apps/web/call-states.html` fixture for layout checks without an API or SFU.
