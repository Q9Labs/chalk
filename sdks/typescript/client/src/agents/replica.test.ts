import { afterEach, expect, it, vi } from "vitest";
import { AGENT, MALIK, NORA, agentsReplica, wireCard, wireResponse } from "./test-support";

afterEach(() => {
  vi.useRealTimers();
});

it("replaces its state with each snapshot and folds cards by revision", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agents_snapshot", cards: [wireCard({ revision: 2 })], responses: [wireResponse(NORA, { answer: ["option-1"] })], private_messages: [] });
  expect(replica.getSnapshot()).toMatchObject({ status: "ready", cards: [{ cardId: "lunch", revision: 2, senderParticipantId: AGENT }], responses: [{ responderParticipantId: NORA, values: { answer: ["option-1"] } }] });

  receive({ type: "agent_card", card: wireCard({ revision: 1, title: "Older" }) });
  expect(replica.getSnapshot().cards[0]?.title).toBe("Lunch");
  receive({ type: "agent_card", card: wireCard({ revision: 3, state: "closed" }) });
  expect(replica.getSnapshot().cards[0]).toMatchObject({ revision: 3, state: "closed" });

  receive({ type: "agents_snapshot", cards: [], responses: [], private_messages: [] });
  expect(replica.getSnapshot()).toMatchObject({ cards: [], responses: [] });
});

it("drops a revoked card and the responses to it", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agent_card", card: wireCard() });
  receive({ type: "agent_card_response", response: wireResponse(MALIK, { answer: ["option-2"] }) });
  receive({ type: "agent_card_revoked", card_id: "lunch" });
  expect(replica.getSnapshot()).toMatchObject({ cards: [], responses: [] });
});

it("converts the wire's snake_case blocks to the SDK's camelCase and back", async () => {
  const { replica, outbound, receive } = agentsReplica();
  const sent = replica.sendCard({
    cardId: "standup",
    revision: 1,
    state: "open",
    audience: [NORA],
    responders: null,
    blocks: [
      { type: "timer", endsAt: "2026-12-06T10:05:00.000Z", label: "Time left" },
      { type: "short_text", id: "blocker", label: "Blocked on?", maxLength: 200, required: false },
      { type: "rating", id: "mood", label: "Mood", scale: 5, lowLabel: "Low", required: true },
    ],
    actions: [{ id: "submit", label: "Send", style: "primary" }],
  });
  expect(outbound[0]).toMatchObject({ type: "agent_card_send", card: { card_id: "standup", blocks: [{ ends_at: "2026-12-06T10:05:00.000Z" }, { max_length: 200 }, { low_label: "Low" }] } });
  receive({ type: "agent_card_send_result", request_id: requestId(outbound[0]), outcome: "accepted", card_id: "standup", revision: 1, unsupported_participant_ids: [MALIK] });
  await expect(sent).resolves.toEqual({ kind: "accepted", cardId: "standup", revision: 1, unsupportedParticipantIds: [MALIK] });
});

it("answers a card and reports Sync's rejection with its code", async () => {
  const { replica, outbound, receive } = agentsReplica();
  const answered = replica.respond({ cardId: "lunch", revision: 1, actionId: "submit", values: { answer: ["option-1"] } });
  expect(outbound[0]).toMatchObject({ type: "agent_card_respond", card_id: "lunch", action_id: "submit", values: { answer: ["option-1"] } });
  receive({ type: "agent_card_respond_result", request_id: requestId(outbound[0]), outcome: "rejected", error_code: "already_responded" });
  await expect(answered).resolves.toEqual({ kind: "rejected", reason: "already_responded" });
});

it("keeps an accepted private message and folds the echo of it", async () => {
  const { replica, outbound, receive } = agentsReplica();
  const sent = replica.sendPrivate({ toParticipantId: AGENT, text: "Can you resend the link?" });
  const frame = outbound[0];
  if (frame?.type !== "agent_private_send") throw new Error("expected a private send");
  const message = { message_id: "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c99", client_message_id: frame.client_message_id, from_participant_id: NORA, to_participant_id: AGENT, display_name: "Nora", text: frame.text, created_at: "2026-12-06T10:00:00.000Z" };
  receive({ type: "agent_private_send_result", request_id: frame.request_id, outcome: "accepted", message, recipient_unsupported: false });
  receive({ type: "agent_private_message", message });
  await expect(sent).resolves.toMatchObject({ kind: "accepted", recipientUnsupported: false, message: { text: "Can you resend the link?" } });
  expect(replica.getSnapshot().privateMessages).toHaveLength(1);
});

it("settles a command as delivery_unknown when the connection drops or Sync never answers", async () => {
  vi.useFakeTimers();
  const { replica } = agentsReplica();
  const dropped = replica.respond({ cardId: "lunch", revision: 1, actionId: "submit", values: {} });
  replica.disconnected(false);
  await expect(dropped).resolves.toEqual({ kind: "delivery_unknown" });
  expect(replica.getSnapshot().status).toBe("connecting");
  await expect(replica.respond({ cardId: "lunch", revision: 1, actionId: "submit", values: {} })).resolves.toEqual({ kind: "unavailable" });
});

it("empties and stays unavailable when Sync does not offer agents", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agent_card", card: wireCard() });
  replica.welcomed(false);
  expect(replica.getSnapshot()).toMatchObject({ status: "unavailable", cards: [] });
});

function requestId(frame: unknown): string {
  if (typeof frame === "object" && frame !== null && "request_id" in frame && typeof frame.request_id === "string") return frame.request_id;
  throw new Error("frame has no request id");
}

it("rejects a card that breaks the contract before anything is sent", async () => {
  const { replica, outbound } = agentsReplica();
  await expect(replica.sendCard({ cardId: "has spaces", revision: 1, state: "open", audience: null, responders: null, blocks: [{ type: "text", text: "Hi" }], actions: [] })).rejects.toThrow();
  expect(outbound).toEqual([]);
});
