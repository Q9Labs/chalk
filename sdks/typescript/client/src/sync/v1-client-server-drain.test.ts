import { describe, expect, it } from "vitest";
import { recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";

// A Sync deploy closes every live socket with 1012. The call UI keeps that brief drop hidden, so the snapshot must
// say the outage began with a server drain, and stop saying so once Sync is live again or the drop was the network's.
async function liveClient() {
  const harness = recordingClient({ reconnectDelayMs: 1 });
  const initial = stateWithPeer("collaborator");
  const snapshot = await wireSnapshot(initial);
  const state = { ...initial, stateDigest: snapshot.state_digest };
  await harness.client.start();
  harness.sockets[0]!.open();
  await settle();
  await recoverSocket(harness.client, harness.sockets[0]!, state, snapshot, "snapshot");
  expect(harness.client.getSnapshot().connection.phase).toBe("live");
  return { ...harness, state, snapshot };
}

async function drop(harness: Awaited<ReturnType<typeof liveClient>>, code: number) {
  harness.sockets.at(-1)!.close(code, code === 1012 ? "server draining" : undefined);
  harness.clock.advance(0);
  await settle();
}

describe("V1SyncClient server drain", () => {
  it("marks an outage that Sync began with 1012 until Sync is live again", async () => {
    const harness = await liveClient();
    expect(harness.client.getSnapshot().connection.serverDrain).toBeUndefined();

    await drop(harness, 1012);
    expect(harness.client.getSnapshot().connection.phase).not.toBe("live");
    expect(harness.client.getSnapshot().connection.serverDrain).toBe(true);

    // A redial refused while the new Sync starts does not turn the drain into a network outage.
    harness.clock.advance(1);
    harness.sockets[1]!.close(1006);
    harness.clock.advance(0);
    await settle();
    expect(harness.client.getSnapshot().connection.serverDrain).toBe(true);

    harness.clock.advance(5_000);
    const socket = harness.sockets.at(-1)!;
    socket.open();
    await settle();
    await recoverSocket(harness.client, socket, harness.state, harness.snapshot, "up_to_date");
    expect(harness.client.getSnapshot().connection.phase).toBe("live");
    expect(harness.client.getSnapshot().connection.serverDrain).toBeUndefined();
  });

  it("does not mark a network drop", async () => {
    const harness = await liveClient();
    await drop(harness, 1006);
    expect(harness.client.getSnapshot().connection.phase).not.toBe("live");
    expect(harness.client.getSnapshot().connection.serverDrain).toBeUndefined();
  });
});
