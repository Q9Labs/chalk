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

async function refuseHello(reason: string) {
  const board = whiteboard();
  const started = board.client.startSceneSubscription().catch((cause: unknown) => cause);
  await flush();
  board.sockets[0]!.onopen?.();
  await flush();
  board.sockets[0]!.onclose?.({ code: 1008, reason });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await flush();
  return { ...board, started };
}

// A Participant whose seat ended (left, removed, presence expired) kept redialing the whiteboard with the same token,
// and the call surface restarted that ladder three more times: one ended seat logged up to 20 refusals.
it("stops at the first refusal that found no active seat", async () => {
  const board = await refuseHello("policy violation");
  expect(board.sockets).toHaveLength(1);
  expect(board.summaries.at(-1)).toMatchObject({ status: "failed", error: { code: "permission_denied", recoverable: false } });
  await expect(board.started).resolves.toMatchObject({ code: "permission_denied" });
});

it("still retries a hello whose token was rejected, as after a key rotation", async () => {
  const board = await refuseHello("invalid token");
  expect(board.sockets).toHaveLength(2);
  await board.client.stopSceneSubscription();
});
