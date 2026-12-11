import { expect, it } from "vitest";
import type { SyncSocket } from "../sync/types";
import type { ChalkWhiteboardSummary } from "./types";
import { ChalkWhiteboardV1Client } from "./v1-client";

class FakeSocket implements SyncSocket {
  onopen: SyncSocket["onopen"] = null;
  onmessage: SyncSocket["onmessage"] = null;
  onclose: SyncSocket["onclose"] = null;
  onerror: SyncSocket["onerror"] = null;
  send(): void {}
  close(): void {}
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

function whiteboard() {
  const sockets: FakeSocket[] = [];
  const summaries: ChalkWhiteboardSummary[] = [];
  const client = new ChalkWhiteboardV1Client({
    url: "wss://sync.test/v1/whiteboard",
    token: async () => "token",
    webSocket: { connect: () => sockets[sockets.push(new FakeSocket()) - 1]! },
    files: { getDownloadUrl: async () => ({ downloadUrl: "https://files.test/download", expiresAt: "2100-01-01T00:00:00.000Z" }) },
    reconnectDelayMs: 0,
    watchdog: false,
  });
  client.subscribeSummary((summary) => summaries.push(summary));
  return { client, sockets, summaries };
}

const welcome = JSON.stringify({
  type: "welcome",
  protocol: "whiteboard-v1",
  participant_id: "11111111-1111-4111-8111-111111111111",
  participant_generation: 1,
  capabilities: ["drawWhiteboard"],
  participant_capabilities: ["drawWhiteboard"],
  scene_id: "22222222-2222-4222-8222-222222222222",
  revision: "0",
  can_draw: true,
});

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await flush();
}

async function openBoard() {
  const board = whiteboard();
  const started = board.client.startSceneSubscription().catch((cause: unknown) => cause);
  await flush();
  board.sockets[0]!.onopen?.();
  await flush();
  return { ...board, started };
}

// Sync publishes live before the entered admission commits, so on a slow join the board's hello can find the seat still
// joining and be refused with the same policy violation an ended seat gets. That refusal must not end the board.
it("comes up once Sync admits the seat after refusing a hello that arrived while it was still joining", async () => {
  const board = await openBoard();
  board.sockets[0]!.onclose?.({ code: 1008, reason: "policy violation" });
  await settle();
  expect(board.sockets).toHaveLength(2);
  board.sockets[1]!.onopen?.();
  await flush();
  board.sockets[1]!.onmessage?.({ data: welcome });
  await flush();
  expect(board.summaries.at(-1)).toMatchObject({ status: "loading", error: null });
  await board.client.stopSceneSubscription();
});

// A Participant whose seat ended (left, removed, presence expired) kept redialing the whiteboard with the same token,
// and the call surface restarted that ladder three more times: one ended seat logged up to 20 refusals.
it("stops when Sync closes a live board because its seat ended", async () => {
  const board = await openBoard();
  board.sockets[0]!.onmessage?.({ data: welcome });
  await flush();
  board.sockets[0]!.onclose?.({ code: 1008, reason: "policy violation" });
  await settle();
  expect(board.sockets).toHaveLength(1);
  expect(board.summaries.at(-1)).toMatchObject({ status: "failed", error: { code: "permission_denied", recoverable: false } });
});

it("still retries a hello whose token was rejected, as after a key rotation", async () => {
  const board = await openBoard();
  board.sockets[0]!.onclose?.({ code: 1008, reason: "invalid token" });
  await settle();
  expect(board.sockets).toHaveLength(2);
  await board.client.stopSceneSubscription();
});
