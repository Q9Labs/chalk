import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollScheduler } from "./poll-scheduler";
import { SYNC_OFF_REPOLL_MS, SYNC_OFF_REPOLL_STEP_MS } from "./sfu-limits";

const IDLE_MS = 15_000;

/** A receiver whose Sync roster turned a source off at time 0 while the sender's SFU close lands at closedAt. */
function receiverAfterSyncOff(closedAt: number) {
  const listings: number[] = [];
  let listed = true;
  const scheduler = new PollScheduler({
    intervalMs: () => IDLE_MS,
    canPoll: () => true,
    hidden: () => false,
    pullIncomplete: () => false,
    heldTrackOff: () => listed,
    run: async () => {
      if (!scheduler.tryBeginRefresh()) return;
      listings.push(Date.now());
      listed = Date.now() < closedAt;
      scheduler.finishRefresh();
    },
  });
  scheduler.repoll();
  const droppedAt = () => listings.find((at) => at >= closedAt);
  return { scheduler, listings, droppedAt };
}

describe("re-reads after a Sync off", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  // #1981: listings at 0, 150 and 450 ms all missed a close at ~470 ms, so the next rung (1050 ms) dropped the tile
  // 600 ms late on most latency cycles. A close just after any listing must cost at most one short step.
  it.each([170, 460, 470, 520, 1100])("drops the track within one step of an SFU close at %i ms", async (closedAt) => {
    const { droppedAt, scheduler } = receiverAfterSyncOff(closedAt);
    await vi.advanceTimersByTimeAsync(closedAt + SYNC_OFF_REPOLL_STEP_MS);
    expect(droppedAt()).toBeGreaterThanOrEqual(closedAt);
    expect(droppedAt()).toBeLessThanOrEqual(closedAt + SYNC_OFF_REPOLL_STEP_MS);
    scheduler.reset();
  });

  it("returns to the idle cadence once the listing drops the track", async () => {
    const { listings, scheduler } = receiverAfterSyncOff(250);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(listings).toEqual([0, 100, 200, 300]);
    await vi.advanceTimersByTimeAsync(301);
    expect(listings.at(-1)).toBe(300 + IDLE_MS);
    scheduler.reset();
  });

  it("stops re-reading after the bounded schedule when the close never lands", async () => {
    const { listings, scheduler } = receiverAfterSyncOff(Number.POSITIVE_INFINITY);
    const scheduled = SYNC_OFF_REPOLL_MS.reduce((sum, delay) => sum + delay, 0);
    await vi.advanceTimersByTimeAsync(scheduled);
    expect(listings).toHaveLength(SYNC_OFF_REPOLL_MS.length + 1);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(listings).toHaveLength(SYNC_OFF_REPOLL_MS.length + 1);
    scheduler.reset();
  });
});
