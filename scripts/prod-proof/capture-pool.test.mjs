import assert from "node:assert/strict";
import test from "node:test";
import { checkCaptureSlotFree, slotBlockage, waitForCapture } from "./capture-pool.mjs";
import { publicFailure } from "./runtime.mjs";

const ours = "recording-ours";
// Shape observed on nightly 2026-11-08: a healthy Capture for a 1 h Episode kept renewing its lease until
// the recorder's duration_limit, so it held the only slot for an hour. The keys are the ones
// apps/api/internal/httpapi/recording_capture_pool.go returns; the ids are synthetic.
// The observed response did not record two values, so they are placeholders: claimed_at is the job's
// creation time (it was re-leased once, so the last claim is unknown) and lease_expires_at is a time inside
// the hold (the lease was cleared when the job succeeded). The optional observed_at is left out.
const nightlyHold = {
  job_id: "00000000-0000-4000-8000-000000000001",
  recording_id: "00000000-0000-4000-8000-000000000002",
  episode_id: "00000000-0000-4000-8000-000000000003",
  claimed_at: "2026-11-08T16:25:26.431829Z",
  lease_expires_at: "2026-11-08T17:00:00Z",
};
const own = { ...nightlyHold, job_id: "job-ours", recording_id: ours, episode_id: "episode-ours" };
const pool = (overrides) => ({ slots_total: 1, slots_used: 1, held: [], held_by_other_tenants: 0, ...overrides });

function fakeTime() {
  let now = 0;
  return { now: () => now, sleep: async (ms) => void (now += ms) };
}
function run(outcome, { ready = () => false, ...options } = {}) {
  const reads = [];
  const time = fakeTime();
  const result = waitForCapture({
    recordingId: ours,
    ready,
    readPool: async () => {
      reads.push(time.now());
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    time,
    ...options,
  });
  return { result, reads, time };
}

const heldMessage =
  "No capture slot is free: job 00000000-0000-4000-8000-000000000001 has held one since 2026-11-08T16:25:26.431829Z for recording 00000000-0000-4000-8000-000000000002 in Episode 00000000-0000-4000-8000-000000000003. The job renews its lease while it runs, so the hold lasts until the job finishes; the lease now runs to 2026-11-08T17:00:00Z.";

test("a slot held by another job for the whole 20-minute wait fails naming the job and when the wait ran", async () => {
  const { result, reads, time } = run({ pool: pool({ held: [nightlyHold] }) });
  await assert.rejects(result, (error) => {
    assert.equal(error.reason, "capture-slot-held");
    assert.equal(error.message, `${heldMessage} Every slot stayed held from 1970-01-01T00:00:27.000Z to 1970-01-01T00:20:27.000Z, the whole 20-minute wait, so this proof stopped.`);
    return true;
  });
  assert.equal(reads[0], 27_000);
  assert.equal(time.now(), 27_000 + 1_200_000);
});

// 9 Dec 2026 Promote of cafe4b3223: a burst of never-connected public Spaces (issue #1910) took both slots from
// 20:04 to about 20:11 PKT, and the proof failed at its first pool read at 20:08 instead of waiting.
test("a burst of other Tenants' holds is waited out, and Capture then starts", async () => {
  const time = fakeTime();
  const freeAt = 7 * 60_000;
  const reads = [];
  await waitForCapture({
    recordingId: ours,
    ready: () => time.now() >= freeAt + 30_000,
    readPool: async () => {
      reads.push(time.now());
      return { pool: pool({ slots_total: 2, slots_used: time.now() < freeAt ? 2 : 1, held_by_other_tenants: time.now() < freeAt ? 2 : 0 }) };
    },
    time,
  });
  assert.ok(reads.length > 20, `read the pool ${reads.length} times`);
});

test("the Capture timeout pauses while other Tenants hold every slot", async () => {
  const time = fakeTime();
  const freeAt = 10 * 60_000;
  await assert.rejects(
    waitForCapture({
      recordingId: ours,
      ready: () => false,
      readPool: async () => ({ pool: pool({ held_by_other_tenants: time.now() < freeAt ? 1 : 0, slots_used: time.now() < freeAt ? 1 : 0 }) }),
      time,
    }),
    { reason: "timeout" },
  );
  assert.ok(time.now() >= freeAt + 150_000, `timed out at ${time.now()}`);
});

test("a full pool held by other Tenants for the whole wait fails without naming their jobs", async () => {
  const { result } = run({ pool: pool({ held_by_other_tenants: 1 }) });
  await assert.rejects(result, {
    reason: "capture-slot-held",
    message: /^No capture slot is free: 1 of 1 slots are held by jobs from other Tenants\. Those holds end when their jobs finish or their leases expire, so this usually clears without action\. Every slot stayed held from .* the whole 20-minute wait, so this proof stopped\.$/u,
  });
});

test("a slot held by this proof's own job keeps waiting until the timeout", async () => {
  const { result, reads } = run({ pool: pool({ held: [own] }) });
  await assert.rejects(result, { reason: "timeout", message: "Capture was not ready after 180s. The capture pool had 1 of 1 slots in use." });
  assert.equal(reads[0], 27_000);
  assert.equal(reads.at(-1), 180_000);
});

test("an unavailable readout keeps the timeout path and says why", async () => {
  const { result } = run({ unavailable: "API resource not found" });
  await assert.rejects(result, { reason: "timeout", message: "Capture was not ready after 180s. The capture pool could not be read (API resource not found), so it is unknown whether a slot was busy." });
});

test("a job that appears after the first read and holds for the whole wait still fails", async () => {
  let reads = 0;
  const time = fakeTime();
  await assert.rejects(
    waitForCapture({
      recordingId: ours,
      ready: () => false,
      readPool: async () => ({ pool: pool({ slots_used: reads++ === 0 ? 0 : 1, held: reads === 1 ? [] : [nightlyHold] }) }),
      time,
    }),
    { reason: "capture-slot-held" },
  );
});

test("readiness at the early check never reads the pool", async () => {
  const time = fakeTime();
  const reads = [];
  await waitForCapture({
    recordingId: ours,
    ready: () => time.now() >= 27_000,
    readPool: async () => {
      reads.push(time.now());
      return { pool: pool({ held: [nightlyHold] }) };
    },
    time,
  });
  assert.deepEqual(reads, []);
});

test("a pool with a free slot is not a blockage", () => {
  assert.equal(slotBlockage(pool({ slots_total: 2, slots_used: 1, held: [nightlyHold] }), ours), undefined);
});

// An idle capture node scaled to zero reports slots_total 0, so `slots_used < slots_total` cannot hold.
const scaledToZero = (overrides) => pool({ slots_total: 0, slots_used: 0, ...overrides });

test("an idle scaled-to-zero pool is free", async () => {
  assert.equal(slotBlockage(scaledToZero(), ours), undefined);
  await checkCaptureSlotFree(apiRun(scaledToZero()));
});

test("a scaled-to-zero pool with a held job blocks and names it", async () => {
  const held = scaledToZero({ slots_used: 1, held: [nightlyHold] });
  assert.match(slotBlockage(held, ours), /^No capture slot is free: job 00000000-0000-4000-8000-000000000001 has held one since /);
  await assert.rejects(checkCaptureSlotFree(apiRun(held), { time: fakeTime() }), { reason: "capture-slot-held", message: /job 00000000-0000-4000-8000-000000000001/ });
});

test("a scaled-to-zero pool held only for other Tenants blocks without ids", async () => {
  const held = scaledToZero({ held_by_other_tenants: 2 });
  assert.equal(slotBlockage(held, ours), "No capture slot is free: the pool reports no slots, and 2 jobs from other Tenants still hold capacity. Those holds end when their jobs finish or their leases expire, so this usually clears without action.");
  await assert.rejects(checkCaptureSlotFree(apiRun(held), { time: fakeTime() }), { reason: "capture-slot-held" });
});

test("a scaled-to-zero pool holding only this proof's own job is not a blockage", () => {
  assert.equal(slotBlockage(scaledToZero({ slots_used: 1, held: [own] }), ours), undefined);
});

test("the oldest foreign hold is named and the rest are counted", () => {
  const second = { ...nightlyHold, job_id: "job-second" };
  assert.match(slotBlockage(pool({ slots_total: 2, slots_used: 2, held: [nightlyHold, second] }), ours), /^No capture slot is free: job 00000000-0000-4000-8000-000000000001 .* 1 more job also holds a slot\.$/);
});

// The call-artifacts proof uses an automatic Recording, so its id is only known once Capture starts.
const apiRun = (response) => ({
  tenantPath: "/v1/tenants/t1",
  apiRequest: async () => {
    if (response instanceof Error) throw response;
    return response;
  },
});

// A public Space that never connects still holds a slot for its 150 s linger, and anonymous visitors open them in bursts
// (Promote 48165541094 failed at once on "capture pool reports no slots but 4 held by other Tenants' jobs"; all four ended
// within 90 s). The preflight waits a bounded time for such holds to end before it fails.
function pollingRun(responses) {
  const time = fakeTime();
  const reads = [];
  return {
    time,
    reads,
    run: {
      tenantPath: "/v1/tenants/t1",
      apiRequest: async () => {
        reads.push(time.now());
        return responses[Math.min(reads.length - 1, responses.length - 1)];
      },
    },
  };
}

test("call-artifacts preflight waits for another Tenant's hold to end, then starts", async () => {
  const held = scaledToZero({ held_by_other_tenants: 4 });
  const { run: polled, reads, time } = pollingRun([held, held, scaledToZero()]);
  await checkCaptureSlotFree(polled, { time });
  assert.deepEqual(reads, [0, 10_000, 20_000]);
});

test("call-artifacts preflight fails once a hold outlasts the wait, naming it and how long it waited", async () => {
  const { run: polled, reads, time } = pollingRun([pool({ held: [nightlyHold] })]);
  await assert.rejects(checkCaptureSlotFree(polled, { time }), {
    reason: "capture-slot-held",
    message:
      "No capture slot is free: job 00000000-0000-4000-8000-000000000001 has held one since 2026-11-08T16:25:26.431829Z for recording 00000000-0000-4000-8000-000000000002 in Episode 00000000-0000-4000-8000-000000000003. The job renews its lease while it runs, so the hold lasts until the job finishes; the lease now runs to 2026-11-08T17:00:00Z. No slot freed within the 240s wait, so this proof stopped.",
  });
  assert.equal(reads.length, 25);
  assert.equal(time.now(), 240_000);
});

test("call-artifacts preflight fails before the call when another job holds the last slot", async () => {
  await assert.rejects(checkCaptureSlotFree(apiRun(pool({ held: [nightlyHold] })), { time: fakeTime() }), (error) => {
    assert.equal(error.reason, "capture-slot-held");
    assert.match(error.message, /^No capture slot is free: job 00000000-0000-4000-8000-000000000001 has held one since 2026-11-08T16:25:26.431829Z for recording 00000000-0000-4000-8000-000000000002 in Episode 00000000-0000-4000-8000-000000000003\./);
    return true;
  });
});

test("the public CI log names the job holding the slot, and only ids and times from the pool", async () => {
  const lines = [];
  const odd = { ...nightlyHold, recording_id: "free text", lease_expires_at: "soon" };
  await checkCaptureSlotFree(apiRun(pool({ held: [odd] })), { time: fakeTime() }).catch((error) => publicFailure("setup-or-capture", error, (line) => lines.push(line)));
  assert.deepEqual(lines, [
    "PROOF setup-or-capture: failed (capture-slot-held): No capture slot is free: job 00000000-0000-4000-8000-000000000001 has held one since 2026-11-08T16:25:26.431829Z for recording (not an id) in Episode 00000000-0000-4000-8000-000000000003. The job renews its lease while it runs, so the hold lasts until the job finishes; the lease now runs to (not a time). No slot freed within the 240s wait, so this proof stopped.",
  ]);
});

test("call-artifacts preflight passes with a free slot or an unreadable pool", async () => {
  await checkCaptureSlotFree(apiRun(pool({ slots_used: 0 })));
  await checkCaptureSlotFree(apiRun(new Error("HTTP 403")));
});

test("an automatic Recording's own hold is not a blockage once its id is known", async () => {
  let recordingId;
  const nightlyPool = { pool: pool({ held: [nightlyHold] }) };
  const early = run(nightlyPool, { recordingId: () => recordingId });
  recordingId = nightlyHold.recording_id;
  await assert.rejects(early.result, /Capture was not ready after 180s\. /);
  const foreign = run(nightlyPool, { recordingId: () => ours });
  await assert.rejects(foreign.result, /No capture slot is free: job 00000000-0000-4000-8000-000000000001 has held one/);
});
