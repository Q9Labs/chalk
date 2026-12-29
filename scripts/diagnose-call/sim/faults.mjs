/**
 * The fault library: every real-world fault class as one deterministic scenario with what `call`, `sweep` and `--live` must each
 * say about it. They run one engine, so they must all say the same.
 *
 * Each fault has:
 * - `build()`: the scenario, through timeline.mjs, so every store agrees.
 * - `expect`: the findings the fault must produce, by canonical kind, level (`broken`, `degraded` or `note`) and person.
 *   `headline` is the kind the one-line verdict must lead with when another finding competes with it.
 * - `mustNot`: kinds no engine may report, such as a call blamed for a slow speaker.
 * - `only`: the expected findings are all there is above a note, so one fault is not counted twice.
 */
import { ENDINGS } from "./faults-endings.mjs";
import { JOIN_FAULTS } from "./faults-join.mjs";
import { LOOKALIKES } from "./faults-lookalikes.mjs";
import { MEDIA_FAULTS } from "./faults-media.mjs";
import { MISSED } from "./faults-missed.mjs";
import { QUIET } from "./faults-quiet.mjs";
import { SYNC_SILENCES } from "./faults-silence.mjs";
import { SILENT_PUBLISHERS } from "./faults-silent.mjs";
import { TRICKLES } from "./faults-trickle.mjs";

export { proberAndCustomer } from "./faults-media.mjs";

export const FAULTS = [...JOIN_FAULTS, ...MEDIA_FAULTS, ...LOOKALIKES, ...ENDINGS, ...MISSED, ...TRICKLES, ...SILENT_PUBLISHERS, ...QUIET, ...SYNC_SILENCES];
