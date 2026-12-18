import { expect, it } from "vitest";
import { ManualClock } from "../../tests/helpers/manual-clock";
import { recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";

/** Browsers run a background tab's timers at most once a second. */
class BackgroundTabClock extends ManualClock {
  override setTimeout(callback: () => void, milliseconds: number): number {
    return super.setTimeout(callback, Math.max(1000, milliseconds));
  }
}

const STEP_MS = 50;

async function liveClient(clock = new ManualClock()) {
  const { client, sockets } = recordingClient({ clock });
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
  return { run, health };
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
