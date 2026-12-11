/**
 * The fault library: every real-world fault class as one deterministic scenario with what each engine must say about it.
 *
 * Each fault has:
 * - `build()`: the scenario, through timeline.mjs, so every store agrees.
 * - `expect`: the findings the fault must produce, by canonical kind, level (`broken`, `degraded` or `note`) and person.
 *   `headline` is the kind the one-line verdict must lead with when another finding competes with it.
 * - `mustNot`: kinds no engine may report, such as a call blamed for a slow speaker.
 * - `catches`: the engines that must name the fault. An engine not listed must still not call the Episode clean or healthy
 *   without naming a gap.
 * - `todo`: per engine, the audit flaw that keeps it from passing today. A todo assertion still runs; it is reported, not failed,
 *   until the fix lands and the todo is removed.
 */
import { JOIN_FAULTS } from "./faults-join.mjs";
import { MEDIA_FAULTS } from "./faults-media.mjs";

export { proberAndCustomer } from "./faults-media.mjs";

export const FAULTS = [...JOIN_FAULTS, ...MEDIA_FAULTS];
