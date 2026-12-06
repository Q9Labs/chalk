import { expect, it, vi } from "vitest";
import { createAgentsLink } from "./link";
import { wireCard } from "./test-support";

const emptySnapshot = { type: "agents_snapshot", cards: [], responses: [], private_messages: [] };

function link() {
  const sent: string[] = [];
  let invalid = 0;
  let sequence = 0;
  const nextId = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
  const agents = createAgentsLink({ send: (wire) => sent.push(wire) > 0, requestId: nextId, messageId: nextId, invalid: () => (invalid += 1) });
  return { agents, sent, invalid: () => invalid };
}

it("loads the replica with the first frame and applies the frames that wait for it in order", async () => {
  const { agents } = link();
  agents.receive(emptySnapshot);
  expect(agents.getSnapshot()).toEqual({ status: "connecting", cards: [], responses: [], privateMessages: [] });
  agents.receive({ type: "agent_card", card: wireCard() });
  agents.receive({ type: "agent_card", card: wireCard({ revision: 2, title: "Dinner" }) });
  await vi.dynamicImportSettled();
  expect(agents.getSnapshot()).toMatchObject({ status: "ready", cards: [{ cardId: "lunch", revision: 2, title: "Dinner" }] });
});

it("loads the replica for a command and sends it once ready", async () => {
  const { agents, sent } = link();
  agents.receive(emptySnapshot);
  void agents.respond({ cardId: "lunch", revision: 1, actionId: "submit", values: { answer: ["option-1"] } });
  await vi.dynamicImportSettled();
  expect(sent.map((wire) => JSON.parse(wire).type)).toEqual(["agent_card_respond"]);
});

it("asks the connection to recover when a waiting frame breaks the contract", async () => {
  const { agents, invalid } = link();
  agents.receive({ type: "agent_card", card: { card_id: "lunch" } });
  await vi.dynamicImportSettled();
  expect(invalid()).toBe(1);
});

it("drops waiting frames on a disconnect, since the next welcome's snapshot replaces them", async () => {
  const { agents } = link();
  agents.receive({ type: "agents_snapshot", cards: [wireCard()], responses: [], private_messages: [] });
  agents.disconnected(false);
  await vi.dynamicImportSettled();
  expect(agents.getSnapshot()).toEqual({ status: "connecting", cards: [], responses: [], privateMessages: [] });
});
