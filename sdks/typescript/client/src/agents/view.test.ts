import { expect, it } from "vitest";
import { agentCardAnswerComplete, agentCardAnswerText, agentCardViews, agentConversations } from "./view";
import { AGENT, MALIK, NORA, agentsReplica, wireCard, wireResponse } from "./test-support";

const roster = [
  { participantId: AGENT, displayName: "Notes agent" },
  { participantId: NORA, displayName: "Nora" },
  { participantId: MALIK, displayName: "Malik" },
];

it("lets a person answer once, then shows their answer across revisions", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agent_card", card: wireCard() });
  expect(agentCardViews(replica.getSnapshot(), NORA, roster)).toMatchObject([{ agentName: "Notes agent", onlyYou: false, answer: null, canAnswer: true }]);

  receive({ type: "agent_card_response", response: wireResponse(NORA, { answer: ["option-2"] }) });
  receive({ type: "agent_card", card: wireCard({ revision: 2, state: "closed" }) });
  const [view] = agentCardViews(replica.getSnapshot(), NORA, roster);
  expect(view).toMatchObject({ canAnswer: false, answer: { revision: 1 } });
  expect(view && view.answer ? agentCardAnswerText(view.card, view.answer) : null).toBe("Sushi");
});

it("asks again after the Agent replaces an answered card, and keeps the answer through a close and a reconnect", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agent_card", card: wireCard() });
  receive({ type: "agent_card_response", response: wireResponse(NORA, { answer: ["option-2"] }) });
  receive({ type: "agent_card", card: wireCard({ revision: 2 }) });
  expect(agentCardViews(replica.getSnapshot(), NORA, roster)).toMatchObject([{ answer: null, canAnswer: true }]);

  receive({ type: "agent_card_response", response: wireResponse(NORA, { answer: ["option-1"] }, 2) });
  receive({ type: "agent_card", card: wireCard({ revision: 3, state: "closed" }) });
  expect(agentCardViews(replica.getSnapshot(), NORA, roster)).toMatchObject([{ answer: { revision: 2 }, canAnswer: false }]);

  replica.disconnected(false);
  replica.welcomed(true);
  receive({ type: "agents_snapshot", cards: [wireCard({ revision: 3, state: "closed" })], responses: [wireResponse(NORA, { answer: ["option-1"] }, 2)], private_messages: [] });
  expect(agentCardViews(replica.getSnapshot(), NORA, roster)).toMatchObject([{ answer: { revision: 2 }, canAnswer: false }]);
});

it("marks a card addressed to one person and keeps non-responders from answering", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agent_card", card: wireCard({ audience: [NORA, MALIK], responders: [MALIK] }) });
  expect(agentCardViews(replica.getSnapshot(), NORA, roster)).toMatchObject([{ onlyYou: false, canAnswer: false }]);
  receive({ type: "agent_card", card: wireCard({ revision: 2, audience: [NORA], responders: null }) });
  expect(agentCardViews(replica.getSnapshot(), NORA, roster)).toMatchObject([{ onlyYou: true, canAnswer: true }]);
});

it("needs every required input before an action may send", () => {
  const { replica, receive } = agentsReplica();
  receive({ type: "agent_card", card: wireCard() });
  const card = replica.getSnapshot().cards[0];
  if (!card) throw new Error("expected a card");
  expect(agentCardAnswerComplete(card, {})).toBe(false);
  expect(agentCardAnswerComplete(card, { answer: [] })).toBe(false);
  expect(agentCardAnswerComplete(card, { answer: ["option-1"] })).toBe(true);
});

it("groups private messages by the Agent on the other side", () => {
  const { replica, receive } = agentsReplica();
  const message = (id: string, from: string, to: string, text: string) => ({ message_id: id, client_message_id: id, from_participant_id: from, to_participant_id: to, display_name: from === AGENT ? "Notes agent" : "Nora", text, created_at: "2026-12-06T10:00:00.000Z" });
  receive({ type: "agent_private_message", message: message("018f2f65-2a77-7a44-8e9a-5b0b6f8d4c31", AGENT, NORA, "Your link") });
  receive({ type: "agent_private_message", message: message("018f2f65-2a77-7a44-8e9a-5b0b6f8d4c32", NORA, AGENT, "Thanks") });
  expect(agentConversations(replica.getSnapshot(), NORA, roster)).toMatchObject([{ agentParticipantId: AGENT, agentName: "Notes agent", messages: [{ text: "Your link" }, { text: "Thanks" }] }]);
});
