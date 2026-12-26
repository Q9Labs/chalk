import { expect, it } from "vitest";
import type { ConnectionSyncClient } from "../connection/dependencies";
import { V1SyncError } from "../sync/v1-error";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

it("keeps a message and a raised hand from the first moment after the socket is lost, and sends each once when it is back", async () => {
  const platform = createCoreTestPlatform();
  const sent: string[] = [];
  Object.assign(platform.sync, {
    sendChatMessage: async ({ clientMessageId, text }: { clientMessageId: string; text: string }) => {
      sent.push(text);
      return { messageId: "message-1", clientMessageId, sequence: "1", participantId: "participant-1", displayName: "Nora", text, createdAt: new Date().toISOString(), attachments: [] };
    },
    setHandRaised: async (raised: boolean) => void sent.push(raised ? "hand up" : "hand down"),
  } satisfies Partial<Record<keyof ConnectionSyncClient, unknown>>);
  const client = createSpaceClientForPlatform({ space: "space-1", getAccess: async () => opaqueAccessGrant(1) }, platform);
  await client.join({ microphone: false, camera: false });
  const phase = (next: "recovering" | "live") => platform.emitSync({ ...platform.sync.getSnapshot(), connection: { ...platform.sync.getSnapshot().connection, phase: next } });

  // A server that hands over closes the socket, and the client is back well within the time after which it counts as reconnecting.
  phase("recovering");
  await settled();
  const actions = Promise.all([client.chat.send({ text: "on my way" }), client.participants.raiseHand()]);
  await settled();
  expect(sent).toEqual([]);
  expect(client.getSnapshot().chat.pendingSends.map(({ status }) => status)).toEqual(["queued"]);

  phase("live");
  await actions;
  expect(sent).toEqual(["on my way", "hand up"]);
  expect(client.getSnapshot().chat).toMatchObject({ pendingSends: [], messages: [{ text: "on my way" }] });
  expect(client.getSnapshot().offline.pending).toEqual([]);
  await client.leave();
});

it("sends a message again under its own ID when the socket closed before Sync answered", async () => {
  const platform = createCoreTestPlatform();
  const phase = (next: "recovering" | "live") => platform.emitSync({ ...platform.sync.getSnapshot(), connection: { ...platform.sync.getSnapshot().connection, phase: next } });
  const sent: string[] = [];
  Object.assign(platform.sync, {
    sendChatMessage: async ({ clientMessageId, text }: { clientMessageId: string; text: string }) => {
      sent.push(clientMessageId);
      if (sent.length === 1) {
        phase("recovering");
        throw new V1SyncError("closed", "disconnected_before_delivery");
      }
      return { messageId: "message-1", clientMessageId, sequence: "1", participantId: "participant-1", displayName: "Nora", text, createdAt: new Date().toISOString(), attachments: [] };
    },
  } satisfies Partial<Record<keyof ConnectionSyncClient, unknown>>);
  const client = createSpaceClientForPlatform({ space: "space-1", getAccess: async () => opaqueAccessGrant(1) }, platform);
  await client.join({ microphone: false, camera: false });

  const message = client.chat.send({ text: "on my way" });
  await settled();
  expect(client.getSnapshot().chat.pendingSends.map(({ status }) => status)).toEqual(["queued"]);
  phase("live");
  await expect(message).resolves.toMatchObject({ text: "on my way" });
  expect(sent).toEqual([sent[0], sent[0]]);
  expect(client.getSnapshot().chat.pendingSends).toEqual([]);
  await client.leave();
});
