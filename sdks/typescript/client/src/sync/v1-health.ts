/** Presentation health, independent of transport reconnection and its 60-second watchdog. */
export type SyncHealth = "healthy" | "degraded" | "recovering";

// Silence is how long a ping has waited for its answer, never the time between answers: a background tab runs its timers once a
// second or slower, so its pings and answers come late on a healthy link.
// One-in-four replies to 500 ms probes arrive every 2 s. Eight silent probe intervals
// distinguish that lossy-but-open path from an outage; one reply cannot clear an outage.
export const SYNC_HEALTH_BUDGET = {
  probeIntervalMs: 500,
  degradedAfterMs: 750,
  recoveringAfterMs: 4000,
  stablePongsForMs: 2000,
} as const;

export class V1SyncHealth {
  health: SyncHealth = "healthy";
  // When the first ping since the last answer was sent, or null while none waits.
  #waitingSince: number | null = null;
  #stableSince: number | null = null;

  observePing(now: number): void {
    this.#waitingSince ??= now;
  }

  observePong(now: number): void {
    this.check(now);
    this.#waitingSince = null;
    if (this.health === "healthy") return;
    this.#stableSince ??= now;
    if (now - this.#stableSince >= SYNC_HEALTH_BUDGET.stablePongsForMs) {
      this.health = "healthy";
      this.#stableSince = null;
    }
  }

  check(now: number): void {
    const silence = this.#waitingSince === null ? 0 : now - this.#waitingSince;
    if (silence >= SYNC_HEALTH_BUDGET.degradedAfterMs) this.#stableSince = null;
    if (silence >= SYNC_HEALTH_BUDGET.recoveringAfterMs) this.health = "recovering";
    else if (silence >= SYNC_HEALTH_BUDGET.degradedAfterMs && this.health === "healthy") this.health = "degraded";
  }
}
