import { decodeAgentsClientFrame, type AgentsClientFrame } from "../generated/sync-agents";
import { AgentsReplica } from "./replica";

export const AGENT = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c21";
export const NORA = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c22";
export const MALIK = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c23";

let sequence = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

/** A replica whose frames go through the generated agents codec both ways, as they do on a real socket. */
export function agentsReplica() {
  const outbound: AgentsClientFrame[] = [];
  const replica = new AgentsReplica({
    send: (wire) => {
      outbound.push(decodeAgentsClientFrame(JSON.parse(wire)));
      return true;
    },
    requestId: nextId,
    messageId: nextId,
  });
  const receive = (wire: unknown) => replica.receive(JSON.parse(JSON.stringify(wire)));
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
