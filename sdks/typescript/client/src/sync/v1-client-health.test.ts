import { expect, it } from "vitest";
import { ManualClock } from "../../tests/helpers/manual-clock";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";

/** Browsers run a background tab's timers at most once a second. */
class BackgroundTabClock extends ManualClock {
  override setTimeout(callback: () => void, milliseconds: number): number {
    return super.setTimeout(callback, Math.max(1000, milliseconds));
  }
}

/** A laptop that sleeps: time passes and no timer runs until it wakes. */
class SleepingClock extends ManualClock {
  #slept = 0;
  sleep(milliseconds: number): void {
    this.#slept += milliseconds;
  }
  override now(): number {
    return super.now() + this.#slept;
  }
}

const STEP_MS = 50;

async function liveClient(clock = new ManualClock()) {
  const silences: TransportDiagnostic[] = [];
  const { client, sockets } = recordingClient({
    clock,
    monotonic: () => clock.now(),
    onDiagnostic: (event) => {
      if (event.event === "sync_heartbeat_gap") silences.push(event);
    },
  });
  const initial = stateWithPeer("collaborator");
  const snapshot = await wireSnapshot(initial);
  await client.start();
  const socket = sockets[0]!;
  socket.open();
  await settle();
  await recoverSocket(client, socket, { ...initial, stateDigest: snapshot.state_digest }, snapshot, "snapshot");
  const pings = () => socket.frames().filter((frame) => frame.type === "ping").length;
  const health = () => client.getSnapshot().connection.health;
  let answered = 0;
  /** Runs the clock and returns every health seen. A responsive Sync answers each ping 50 to 100 ms after it was sent. */
  const run = async (milliseconds: number, responsive: boolean) => {
    const seen = new Set<string | undefined>();
    for (let elapsed = 0; elapsed < milliseconds; elapsed += STEP_MS) {
      const due = pings();
      clock.advance(STEP_MS);
      for (; responsive && answered < due; answered++) socket.receive({ type: "pong" });
      await settle();
      seen.add(health());
    }
    return [...seen];
  };
  return { run, health, silences, connects: () => sockets.length };
}

it("stays healthy in a background tab whose timers run once a second", async () => {
  const { run } = await liveClient(new BackgroundTabClock());
  expect(await run(30_000, true)).toEqual(["healthy"]);
});

it.each([
  ["a visible tab", () => new ManualClock()],
  ["a background tab", () => new BackgroundTabClock()],
])("degrades and then recovers in %s when Sync stops answering", async (_tab, clock) => {
  const { run, health } = await liveClient(clock());
  expect(await run(5000, true)).toEqual(["healthy"]);
  await run(2500, false);
  expect(health()).toBe("degraded");
  await run(4000, false);
  expect(health()).toBe("recovering");
  // One answer does not clear an outage; steady answers do.
  await run(1000, true);
  expect(health()).not.toBe("healthy");
  await run(5000, true);
  expect(health()).toBe("healthy");
});

it("stays degraded while only one ping in four is answered", async () => {
  const { run, health } = await liveClient();
  await run(3000, false);
  for (let burst = 0; burst < 5; burst++) {
    await run(100, true);
    await run(1900, false);
    expect(health()).not.toBe("healthy");
  }
});

it.each([
  ["a visible tab", () => new ManualClock()],
  ["a background tab", () => new BackgroundTabClock()],
])("replaces a socket in %s once it has been silent for 10 to 15 seconds", async (_tab, clock) => {
  const { run, connects, silences } = await liveClient(clock());
  await run(5000, true);
  await run(9500, false);
  expect(connects()).toBe(1);
  await run(8500, false);
  expect(connects()).toBe(2);
  expect(silences).toEqual([expect.objectContaining({ outcome: "failed" })]);
  expect(silences[0]!.duration_ms).toBeGreaterThanOrEqual(10_000);
  expect(silences[0]!.duration_ms).toBeLessThanOrEqual(17_000);
});

it("keeps a socket whose computer slept, once the answers that waited for it arrive", async () => {
  const clock = new SleepingClock();
  const { run, connects, silences } = await liveClient(clock);
  await run(5000, true);
  await run(500, false);
  clock.sleep(50_000);
  await run(1000, false);
  await run(5000, true);
  expect(connects()).toBe(1);
  expect(silences).toEqual([]);
});

it("reports a silence that ended with late answers, and says nothing about one too short to show", async () => {
  const { run, connects, silences } = await liveClient();
  await run(5000, true);
  await run(3000, false);
  await run(5000, true);
  expect(silences).toEqual([]);
  await run(7000, false);
  await run(5000, true);
  expect(connects()).toBe(1);
  expect(silences).toEqual([expect.objectContaining({ outcome: "succeeded", attempt: expect.any(Number) })]);
  expect(silences[0]!.duration_ms).toBeGreaterThanOrEqual(6500);
});
