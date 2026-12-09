import { setTimeout as delay } from "node:timers/promises";
import { ProofError } from "./runtime.mjs";

/** Reads the Tenant's view of the Capture pool without ever failing the proof. */
export async function readCapturePool(run) {
  try {
    return { pool: await run.apiRequest("GET", `${run.tenantPath}/recording-capture-pool`) };
  } catch (error) {
    return { unavailable: error.message };
  }
}

/**
 * Says why no slot is free for this proof's Recording, or returns nothing when one is or may become free.
 * An idle scaled-to-zero pool reports `slots_total` 0, so there `slots_used < slots_total` can never hold:
 * it is free only when no job holds a slot.
 */
export function slotBlockage(pool, recordingId) {
  const scaledToZero = pool.slots_total === 0;
  const heldByOthers = Math.max(pool.slots_used, pool.held_by_other_tenants);
  const full = scaledToZero ? pool.held.length > 0 || heldByOthers > 0 : pool.slots_used >= pool.slots_total;
  if (!full) return;
  if (pool.held.some((slot) => slot.recording_id === recordingId)) return;
  const [oldest] = pool.held;
  if (!oldest) {
    return scaledToZero ? `capture pool reports no slots but ${heldByOthers} held by other Tenants' jobs` : `capture pool full: ${pool.slots_used} of ${pool.slots_total} slots held by other Tenants' jobs`;
  }
  const more = pool.held.length > 1 ? ` (+${pool.held.length - 1} more)` : "";
  return `capture slot held by job ${id(oldest.job_id)} since ${instant(oldest.claimed_at)} (recording ${id(oldest.recording_id)}, Episode ${id(oldest.episode_id)}, lease expires ${instant(oldest.lease_expires_at)})${more}`;
}

// The blockage is printed in the public CI log so the holder can be looked up, so a value from the pool appears only when it is an id or a time.
const id = (value) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value) ? value : "(not an id)");
const instant = (value) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/u.test(value) ? value : "(not a time)");

/** A capture-slot-held failure whose reason publicFailure prints, like a measured check's. */
function slotHeld(reason) {
  const error = new ProofError("capture-slot-held", reason);
  error.measured = true;
  return error;
}

const clock = { now: Date.now, sleep: (ms, signal) => delay(ms, undefined, { signal }) };

/**
 * Before a call starts, waits up to `waitMs` for another job's hold on the last free slot to end, and fails naming the
 * hold when it outlasts the wait. A public Space that never connects holds a slot for its 150 s linger, and anonymous
 * visitors open them in bursts, so a hold that ends within minutes is traffic rather than a broken pool.
 */
export async function checkCaptureSlotFree(run, { waitMs = 240_000, intervalMs = 10_000, time = clock } = {}) {
  const started = time.now();
  for (;;) {
    const { pool } = await readCapturePool(run);
    const reason = pool && slotBlockage(pool);
    if (!reason) return;
    const waited = time.now() - started;
    if (waited >= waitMs) throw slotHeld(`${reason}; still held after waiting ${waitMs / 1000}s`);
    if (waited === 0) console.log(`Waiting up to ${waitMs / 1000}s for a capture slot: ${reason}`);
    await time.sleep(Math.min(intervalMs, waitMs - waited));
  }
}

function describeCapturePool(outcome) {
  if (outcome.unavailable) return `capture pool readout unavailable: ${outcome.unavailable}`;
  const { pool } = outcome;
  return `capture pool: ${pool.slots_used} of ${pool.slots_total} slots in use`;
}

/**
 * Waits for `ready()`. Without progress, reads the Capture pool after
 * `checkAfterMs` and again at the timeout, and fails at once when another job
 * holds the last free slot. `recordingId` may be a function when the Recording
 * is only known once Capture starts (automatic Recording policy).
 */
export async function waitForCapture({ recordingId, ready, readPool, signal, timeoutMs = 180_000, checkAfterMs = 25_000, intervalMs = 3000, time = clock }) {
  const started = time.now();
  let checked = false;
  const blockage = async () => {
    const outcome = await readPool();
    const own = typeof recordingId === "function" ? recordingId() : recordingId;
    return { outcome, reason: outcome.pool && slotBlockage(outcome.pool, own) };
  };
  while (time.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    if (await ready()) return;
    if (!checked && time.now() - started >= checkAfterMs) {
      checked = true;
      const { reason } = await blockage();
      if (reason) throw slotHeld(reason);
    }
    await time.sleep(intervalMs, signal);
  }
  const { outcome, reason } = await blockage();
  if (reason) throw slotHeld(reason);
  throw new ProofError("timeout", `Capture ready timed out after ${timeoutMs / 1000}s; ${describeCapturePool(outcome)}`);
}
