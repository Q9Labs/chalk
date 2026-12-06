import { decodeV1ClientFrame, decodeV1ServerValue } from "../sync/v1-codec";
import type { SyncV1ClientFrame } from "../generated/sync";
import { AgentsReplica, isAgentsServerFrame } from "./replica";

export const AGENT = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c21";
export const NORA = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c22";
export const MALIK = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c23";

let sequence = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

/** A replica whose frames go through the generated Sync codec both ways, as they do on a real socket. */
export function agentsReplica() {
  const outbound: SyncV1ClientFrame[] = [];
  const replica = new AgentsReplica({
    send: (frame) => {
      outbound.push(decodeV1ClientFrame(JSON.parse(JSON.stringify(frame))));
      return true;
    },
    requestId: nextId,
    messageId: nextId,
  });
  const receive = (wire: unknown) => {
    const frame = decodeV1ServerValue(wire);
    if (!isAgentsServerFrame(frame)) throw new Error(`not an agents frame: ${frame.type}`);
    replica.receive(frame);
  };
  receive({ type: "agents_snapshot", cards: [], responses: [], private_messages: [] });
  return { replica, outbound, receive };
}

export function wireCard(overrides: Record<string, unknown> = {}) {
  return {
    card_id: "lunch",
    revision: 1,
    state: "open",
    audience: null,
    responders: null,
    title: "Lunch",
    blocks: [
      {
        type: "choices",
        id: "answer",
        label: "Where?",
        options: [
          { id: "option-1", label: "Pizza" },
          { id: "option-2", label: "Sushi" },
        ],
        multiple: false,
        required: true,
      },
    ],
    actions: [{ id: "submit", label: "Send", style: "primary" }],
    sender_participant_id: AGENT,
    created_at: "2026-12-06T10:00:00.000Z",
    updated_at: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

export function wireResponse(responder: string, values: Record<string, unknown>, revision = 1) {
  return { card_id: "lunch", revision, responder_participant_id: responder, action_id: "submit", values, created_at: `2026-12-06T10:00:0${revision}.000Z` };
}
