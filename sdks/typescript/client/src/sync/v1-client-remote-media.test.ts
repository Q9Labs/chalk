import { expect, it, vi } from "vitest";
import { commandIds, ownerId, recordingClient, recoverSocket, recoveryId, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";
import { snapshotToState } from "./v1-reducer";

it("tells the media plane once whether the seat's role may receive, and again when the role changes", async () => {
  const remoteMediaAllowedChanged = vi.fn();
  const { client, sockets } = recordingClient({ mediaPlane: { observeLocalPublications: () => () => {}, observeRemotePublications: () => () => {}, setLocalPublicationTarget: async () => ({ outcome: "confirmed" }), remoteMediaAllowedChanged } });
  const snapshot = await wireSnapshot(stateWithPeer("observer"));
  const state = snapshotToState(snapshot);
  await client.start();
  sockets[0]!.open();
  await settle();
  await recoverSocket(client, sockets[0]!, state, snapshot, "snapshot");
  expect(remoteMediaAllowedChanged.mock.calls).toEqual([[true]]);

  const demoted = await wireSnapshot({ ...state, revision: 2, participants: state.participants.map((participant) => (participant.participantId === ownerId ? { ...participant, role: "collaborator", capabilities: state.roleCapabilities.collaborator! } : participant)) });
  sockets[0]!.receive({ type: "event", stream: "control", name: "role_assigned", event_id: recoveryId, base_revision: 1, revision: 2, schema_version: 1, resulting_state_digest: demoted.state_digest, payload: { participant_id: ownerId, role: "collaborator" }, command_id: commandIds[0] });
  await settle();
  expect(client.getSnapshot().control?.revision).toBe(2);
  expect(remoteMediaAllowedChanged.mock.calls).toEqual([[true], [false]]);
  client.stop();
});
