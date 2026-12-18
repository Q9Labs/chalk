import { expect, it } from "vitest";
import type { CallStatsSample } from "./call-stats";
import { createLinkTracker, LINK_MIN_SHOWN_MS } from "./link-quality";

const CLEAN = { send_loss_pct: 0, recv_loss_pct: 0.1, rtt_ms: 80 };
const sample = (stats: Partial<CallStatsSample>): CallStatsSample => ({ ...CLEAN, ...stats }) as CallStatsSample;

/** Feeds 10 s windows to a tracker and returns the tier after the last one. */
function rate(windows: readonly Partial<CallStatsSample>[], syncDegraded = false) {
  let now = 0;
  const tracker = createLinkTracker({ now: () => now });
  for (const window of windows) {
    now += 10_000;
    tracker.observe(sample(window), syncDegraded);
  }
  return tracker.current();
}

it("keeps a clean link good while a remote sender's video is frozen", () => {
  expect(rate(Array.from({ length: 12 }, () => ({ freeze_ms: 10_000 })))).toEqual({ tier: "good" });
});

it.each([
  ["packets this person sends are lost", { send_loss_pct: 6 }, { tier: "weak", reason: "loss" }],
  ["packets this person receives are lost", { recv_loss_pct: 20, freeze_ms: 4_000 }, { tier: "poor", reason: "loss" }],
  ["round trips are slow", { rtt_ms: 450 }, { tier: "weak", reason: "latency" }],
  ["round trips are very slow", { rtt_ms: 900 }, { tier: "poor", reason: "latency" }],
])("rates the link down when %s", (_case, window, quality) => {
  expect(rate([window, window])).toEqual(quality);
});

it("rates the link weak while Sync is degraded", () => {
  expect(rate([{}, {}], true)).toEqual({ tier: "weak", reason: "sync" });
});

it("clears a poor link once its loss is gone, even while remote video stays frozen", () => {
  const frozen = Array.from({ length: LINK_MIN_SHOWN_MS / 10_000 + 1 }, () => ({ freeze_ms: 10_000 }));
  expect(rate([{ recv_loss_pct: 20 }, { recv_loss_pct: 20 }, ...frozen])).toEqual({ tier: "good" });
});
