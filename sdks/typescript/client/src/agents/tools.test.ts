import { expect, it } from "vitest";
import { agentTools, type AgentToolsHost } from "./tools";
import { AGENT, MALIK, NORA, agentsReplica, wireCard, wireResponse } from "./test-support";

/** A Sync stand-in: it accepts each card the tools send and fans the stored card back, as Sync does to the sender. */
function host() {
  const { replica, outbound, receive } = agentsReplica();
  let tick = 0;
  const answerSync = () => {
    const frame = outbound.shift();
    if (frame?.type !== "agent_card_send") return;
    receive({ type: "agent_card", card: { ...frame.card, sender_participant_id: AGENT, created_at: "2026-12-06T10:00:00.000Z", updated_at: `2026-12-06T10:00:0${++tick}.000Z` } });
    receive({ type: "agent_card_send_result", request_id: frame.request_id, outcome: "accepted", card_id: frame.card.card_id, revision: frame.card.revision });
  };
  const toolsHost: AgentToolsHost = {
    snapshot: replica.getSnapshot,
    participants: () => [
      { participantId: AGENT, displayName: "Notes agent" },
      { participantId: NORA, displayName: "Nora" },
      { participantId: MALIK, displayName: "Malik" },
    ],
    selfParticipantId: () => AGENT,
    sendCard: (card) => {
      const result = replica.sendCard(card);
      answerSync();
      return result;
    },
    sendPrivate: (input) => replica.sendPrivate(input),
  };
  return { tools: agentTools(toolsHost), replica, receive, outbound };
}

it("describes every tool with a JSON Schema derived from the schema that decodes its arguments", () => {
  const { tools } = host();
  expect(tools.definitions.map((definition) => definition.name)).toEqual(["list_participants", "show_card", "close_card", "card_answers", "send_private_message", "private_messages"]);
  expect(tools.definitions.find((definition) => definition.name === "show_card")?.parameters).toMatchObject({ type: "object", required: ["card_id", "title"] });
});

it("runs a poll: shows it, reads each person's answer and closes it with totals for everyone", async () => {
  const { tools, replica, receive } = host();
  expect(await tools.call("list_participants", {})).toEqual({
    ok: true,
    result: [
      { participant_id: NORA, name: "Nora" },
      { participant_id: MALIK, name: "Malik" },
    ],
  });

  const shown = await tools.call("show_card", { card_id: "lunch", title: "Lunch", ask: { kind: "choice", label: "Where?", options: ["Pizza", "Sushi"] } });
  expect(shown).toMatchObject({ ok: true, result: { kind: "accepted", revision: 1 } });
  expect(replica.getSnapshot().cards[0]).toMatchObject({
    audience: null,
    actions: [{ id: "submit" }],
    blocks: [
      {
        type: "choices",
        options: [
          { id: "option-1", label: "Pizza" },
          { id: "option-2", label: "Sushi" },
        ],
      },
    ],
  });

  receive({ type: "agent_card_response", response: wireResponse(NORA, { answer: ["option-1"] }) });
  receive({ type: "agent_card_response", response: wireResponse(MALIK, { answer: ["option-1"] }) });
  expect(await tools.call("card_answers", { card_id: "lunch" })).toEqual({
    ok: true,
    result: {
      state: "open",
      answers: [
        { participant_id: NORA, name: "Nora", answer: "Pizza" },
        { participant_id: MALIK, name: "Malik", answer: "Pizza" },
      ],
      totals: ["Pizza: 2", "Sushi: 0"],
    },
  });

  expect(await tools.call("close_card", { card_id: "lunch" })).toMatchObject({ ok: true, result: { kind: "accepted", revision: 2 } });
  expect(replica.getSnapshot().cards[0]).toMatchObject({ state: "closed", blocks: [{ type: "choices" }, { type: "text", text: "Results" }, { type: "list", items: ["Pizza: 2", "Sushi: 0"] }] });
});

it("returns invalid model arguments and Chalk refusals as results the model can read", async () => {
  const { tools, outbound, receive } = host();
  expect(await tools.call("show_card", { card_id: "no spaces allowed", title: "x" })).toMatchObject({ ok: false });
  expect(await tools.call("close_card", { card_id: "missing" })).toEqual({ ok: false, error: "No card missing" });
  expect(await tools.call("explode", {})).toEqual({ ok: false, error: "Unknown tool explode" });
  expect(await tools.call("show_card", { card_id: "lunch", title: "Lunch", participant_ids: [] })).toEqual({ ok: false, error: "participant_ids is empty: name at least one participant, or leave it out to show the card to everyone" });
  expect(outbound).toEqual([]);

  const sent = tools.call("send_private_message", { participant_id: NORA, text: "Your link: https://example.test" });
  const frame = outbound[0];
  if (frame?.type !== "agent_private_send") throw new Error("expected a private send");
  receive({ type: "agent_private_send_result", request_id: frame.request_id, outcome: "rejected", error_code: "rate_limited" });
  expect(await sent).toEqual({ ok: false, error: "Chalk rejected it: rate_limited" });
});

it("keeps every vote after the poll closes and the Agent reconnects, including answers that follow the snapshot", async () => {
  const { tools, replica, receive } = host();
  await tools.call("show_card", { card_id: "lunch", title: "Lunch", ask: { kind: "choice", label: "Where?", options: ["Pizza", "Sushi"] } });
  receive({ type: "agent_card_response", response: wireResponse(NORA, { answer: ["option-1"] }) });
  await tools.call("close_card", { card_id: "lunch" });

  // Reconnect: Sync replays the closed revision with the earlier answers, the ones past its frame budget as response frames.
  replica.disconnected(false);
  replica.welcomed(true);
  receive({ type: "agents_snapshot", cards: [wireCard({ revision: 2, state: "closed" })], responses: [wireResponse(NORA, { answer: ["option-1"] })], private_messages: [] });
  receive({ type: "agent_card_response", response: wireResponse(MALIK, { answer: ["option-2"] }) });

  expect(await tools.call("card_answers", { card_id: "lunch" })).toEqual({
    ok: true,
    result: {
      state: "closed",
      answers: [
        { participant_id: NORA, name: "Nora", answer: "Pizza" },
        { participant_id: MALIK, name: "Malik", answer: "Sushi" },
      ],
      totals: ["Pizza: 1", "Sushi: 1"],
    },
  });
});

it("counts only the answers to the poll that closed, not to a revision it replaced", async () => {
  const { tools, receive } = host();
  await tools.call("show_card", { card_id: "lunch", title: "Lunch", ask: { kind: "choice", label: "Where?", options: ["Pizza", "Sushi"] } });
  receive({ type: "agent_card_response", response: wireResponse(NORA, { answer: ["option-1"] }) });
  await tools.call("show_card", { card_id: "lunch", title: "Dinner", ask: { kind: "choice", label: "Where?", options: ["Tacos", "Ramen"] } });
  expect(await tools.call("close_card", { card_id: "lunch" })).toMatchObject({ ok: true, result: { kind: "accepted", revision: 3 } });
  expect(await tools.call("card_answers", { card_id: "lunch" })).toEqual({ ok: true, result: { state: "closed", answers: [], totals: ["Tacos: 0", "Ramen: 0"] } });
});
