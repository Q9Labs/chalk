import { expect, it } from "vitest";
import { failureFromError, normalizeClientError } from "../space-client/errors";
import { snapshotToState } from "./v1-reducer";
import { commandIds, recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";

/** A live client whose role holds `publishAudio`, `subscribe` and `endEpisode`, and the error it gets when Sync refuses `command`. */
async function refusedWith(reason: string, command: (client: ReturnType<typeof recordingClient>["client"]) => Promise<unknown>): Promise<unknown> {
  const { client, sockets } = recordingClient({});
  const snapshot = await wireSnapshot(stateWithPeer("collaborator"));
  await client.start();
  sockets[0]!.open();
  await settle();
  await recoverSocket(client, sockets[0]!, snapshotToState(snapshot), snapshot, "snapshot");
  const refused = command(client).catch((error: unknown) => error);
  await settle();
  // The exact frame Sync sends today. Nothing in it names the capability.
  sockets[0]!.receive({ type: "ack", command_id: commandIds[0], delivery: "original", outcome: "rejected", reason });
  return refused;
}

it("names the capability a role lacks", async () => {
  const error = await refusedWith("capability_denied", (client) => client.setHandRaised(true, { commandId: commandIds[0] }));
  expect(error).toMatchObject({ message: "capability_denied", code: "rejected", refusal: { capability: "raiseHand", deniedBy: "role" } });
});

it("says the call's policy refused when the role holds the capability", async () => {
  const error = await refusedWith("capability_denied", (client) => client.endEpisode({ commandId: commandIds[0] }));
  expect(error).toMatchObject({ refusal: { capability: "endEpisode", deniedBy: "call_policy" } });
});

it("names no capability when the refusal is about something else", async () => {
  const error = await refusedWith("invalid_state", (client) => client.endEpisode({ commandId: commandIds[0] }));
  expect(error).toMatchObject({ message: "invalid_state", refusal: undefined });
});

it("hands the refusal to the app and leaves the code and message as they were", async () => {
  const error = await refusedWith("capability_denied", (client) => client.setHandRaised(true, { commandId: commandIds[0] }));
  expect(failureFromError(normalizeClientError(error, "command.rejected"))).toEqual({
    code: "command.rejected",
    recoverable: false,
    message: "capability_denied",
    refusal: { capability: "raiseHand", deniedBy: "role" },
  });
});
