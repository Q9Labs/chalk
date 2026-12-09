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
    const cause = scaledToZero ? `the pool reports no slots, and ${heldByOthers} ${heldByOthers === 1 ? "job" : "jobs"} from other Tenants still hold capacity` : `${pool.slots_used} of ${pool.slots_total} slots are held by jobs from other Tenants`;
    return `No capture slot is free: ${cause}. ${OTHER_HOLDS_CLEAR}`;
  }
  const others = pool.held.length - 1;
  const more = others > 0 ? ` ${others} more ${others === 1 ? "job also holds" : "jobs also hold"} a slot.` : "";
  return `No capture slot is free: job ${id(oldest.job_id)} has held one since ${instant(oldest.claimed_at)} for recording ${id(oldest.recording_id)} in Episode ${id(oldest.episode_id)}. The job renews its lease while it runs, so the hold lasts until the job finishes; the lease now runs to ${instant(oldest.lease_expires_at)}.${more}`;
}

const OTHER_HOLDS_CLEAR = "Those holds end when their jobs finish or their leases expire, so this usually clears without action.";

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
 * hold when it outlasts the wait. A hold that ends within minutes is traffic rather than a broken pool. Since #1910 a
 * capture claims a slot only after someone in its call publishes media, so anonymous public Spaces that join and never
 * connect no longer hold slots for their linger; if they show up as holders again, that fix has regressed.
 */
export async function checkCaptureSlotFree(run, { waitMs = 240_000, intervalMs = 10_000, time = clock } = {}) {
  const started = time.now();
  for (;;) {
    const { pool } = await readCapturePool(run);
    const reason = pool && slotBlockage(pool);
    if (!reason) return;
    const waited = time.now() - started;
    if (waited >= waitMs) throw slotHeld(`${reason} No slot freed within the ${waitMs / 1000}s wait, so this proof stopped.`);
    if (waited === 0) console.log(`Waiting up to ${waitMs / 1000}s for a capture slot to free up. ${reason}`);
    await time.sleep(Math.min(intervalMs, waitMs - waited));
  }
}

function describeCapturePool(outcome) {
  if (outcome.unavailable) return `The capture pool could not be read (${outcome.unavailable}), so it is unknown whether a slot was busy.`;
  const { pool } = outcome;
  return `The capture pool had ${pool.slots_used} of ${pool.slots_total} slots in use.`;
}

/**
 * Waits for `ready()`. Without progress, reads the Capture pool from `checkAfterMs` on, every `poolIntervalMs`.
 * While other Tenants' jobs hold every slot, the Capture timeout stops counting and the proof waits up to
 * `heldWaitMs` for a slot: anonymous public Spaces open in bursts and each holds a slot for its 150 s linger
 * (issue #1910), which kept a 2-slot pool full for minutes on 9 Dec. A hold that outlasts the wait fails naming
 * the holder and when the wait ran. `recordingId` may be a function when the Recording is only known once
 * Capture starts (automatic Recording policy).
 */
export async function waitForCapture({ recordingId, ready, readPool, signal, timeoutMs = 180_000, checkAfterMs = 25_000, intervalMs = 3000, poolIntervalMs = 15_000, heldWaitMs = 1_200_000, time = clock }) {
  const started = time.now();
  let blockedMs = 0;
  let blockedSince;
  let lastRead;
  const read = async () => {
    lastRead = time.now();
    const outcome = await readPool();
    const own = typeof recordingId === "function" ? recordingId() : recordingId;
    const reason = outcome.pool && slotBlockage(outcome.pool, own);
    const now = time.now();
    if (reason && blockedSince === undefined) {
      blockedSince = now;
      console.log(`Waiting up to ${heldWaitMs / 60_000} min for a capture slot; the Capture timeout pauses meanwhile. ${reason}`);
    } else if (!reason && blockedSince !== undefined) {
      blockedMs += now - blockedSince;
      console.log(`A capture slot freed up after ${Math.round((now - blockedSince) / 1000)}s.`);
      blockedSince = undefined;
    }
    if (reason && now - blockedSince >= heldWaitMs) {
      throw slotHeld(`${reason} Every slot stayed held from ${stamp(blockedSince)} to ${stamp(now)}, the whole ${heldWaitMs / 60_000}-minute wait, so this proof stopped.`);
    }
    return outcome;
  };
  for (;;) {
    signal?.throwIfAborted();
    if (await ready()) return;
    const now = time.now();
    const unblocked = now - started - blockedMs - (blockedSince === undefined ? 0 : now - blockedSince);
    if (unblocked >= timeoutMs) {
      const outcome = await read();
      if (blockedSince === undefined) throw new ProofError("timeout", `Capture was not ready after ${timeoutMs / 1000}s. ${describeCapturePool(outcome)}`);
    } else if (now - started >= checkAfterMs && (lastRead === undefined || now - lastRead >= poolIntervalMs)) {
      await read();
    }
    await time.sleep(intervalMs, signal);
  }
}

const stamp = (ms) => new Date(ms).toISOString();
