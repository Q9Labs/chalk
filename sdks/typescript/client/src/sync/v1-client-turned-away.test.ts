import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";

beforeEach(() => vi.spyOn(Math, "random").mockReturnValue(0.5));
afterEach(() => vi.restoreAllMocks());

const FRESH_ACCESS_EVERY_MS = 3000;

/** Records which dials asked the server for new access, and when. */
function dialing(freshAccess: () => Promise<string> = async () => "fresh-token") {
  const asked: number[] = [];
  const harness = recordingClient({
    token: async (fresh?: boolean) => {
      if (!fresh) return "held-token";
      asked.push(harness.clock.now());
      return freshAccess();
    },
  });
  return { ...harness, asked };
}

type Harness = ReturnType<typeof dialing>;

/** Runs the clock, answering every socket the client dials with `answer`, the way a server on the other end does. */
async function run(harness: Harness, ms: number, answer: (socket: Harness["sockets"][number]) => void) {
  let answered = 0;
  for (let elapsed = 0; elapsed < ms; elapsed += 50) {
    for (; answered < harness.sockets.length; answered++) {
      answer(harness.sockets[answered]!);
      await settle();
    }
    harness.clock.advance(50);
    await settle();
  }
}

/** iOS reports 1001 for the 1008 with which Sync closes a dead seat. */
const turnAway = (socket: Harness["sockets"][number]) => {
  socket.open();
  socket.close(1001, "");
};

describe("a seat Sync turns away under another close code", () => {
  it("asks for fresh access after two refused sockets and stops on the refusal, inside 5 seconds", async () => {
    const refused = Object.assign(new Error("Participant is inactive"), { code: "access.invalid" });
    const harness = dialing(async () => {
      throw refused;
    });
    await harness.client.start();
    await run(harness, 5000, turnAway);
    expect(harness.asked).toHaveLength(1);
    expect(harness.sockets).toHaveLength(3);
    expect(harness.client.getSnapshot().connection).toMatchObject({ phase: "terminal", terminalReason: "access_rejected" });
  });

  it("dials with the fresh token when the server still knows the seat, and asks again only every few seconds", async () => {
    const harness = dialing();
    await harness.client.start();
    await run(harness, 20_000, turnAway);
    expect(harness.asked.length).toBeGreaterThan(1);
    const gaps = harness.asked.slice(1).map((at, index) => at - harness.asked[index]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(FRESH_ACCESS_EVERY_MS);
    expect(harness.client.getSnapshot().connection.phase).not.toBe("terminal");
  });

  it("keeps its token through a network that never opens a socket and through a restarting server", async () => {
    const offline = dialing();
    await offline.client.start();
    await run(offline, 10_000, (socket) => socket.close(1006, ""));
    expect(offline.asked).toEqual([]);

    const restarting = dialing();
    await restarting.client.start();
    await run(restarting, 10_000, (socket) => {
      socket.open();
      socket.close(1012, "service restart");
    });
    expect(restarting.asked).toEqual([]);
  });

  it("starts counting again once Sync welcomed the seat", async () => {
    const harness = dialing();
    const initial = stateWithPeer("collaborator");
    const snapshot = await wireSnapshot(initial);
    await harness.client.start();
    turnAway(harness.sockets[0]!);
    await run(harness, 300, () => undefined);
    harness.sockets[1]!.open();
    await settle();
    await recoverSocket(harness.client, harness.sockets[1]!, { ...initial, stateDigest: snapshot.state_digest }, snapshot, "snapshot");
    harness.sockets[1]!.close(1001, "");
    await run(harness, 3000, () => undefined);
    expect(harness.sockets.length).toBeGreaterThan(2);
    expect(harness.asked).toEqual([]);
  });
});
