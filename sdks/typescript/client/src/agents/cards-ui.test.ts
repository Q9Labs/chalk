import { expect, it, vi } from "vitest";
import { AgentCardsUi } from "./cards-ui";
import type { AgentCard } from "./types";
import type { AgentCardView } from "./view";

const card: AgentCard = {
  cardId: "lunch",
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
        { id: "a", label: "Pizza" },
        { id: "b", label: "Sushi" },
      ],
      multiple: true,
      required: true,
    },
    { type: "timer", endsAt: "2026-12-06T10:01:05.000Z", label: "Closes in" },
  ],
  actions: [{ id: "submit", label: "Send", style: "primary" }],
  senderParticipantId: "agent",
  createdAt: "2026-12-06T10:00:00.000Z",
  updatedAt: "2026-12-06T10:00:00.000Z",
};
const view: AgentCardView = { card, agentName: "Notes agent", onlyYou: false, answer: null, canAnswer: true };

it("builds an answer, sends it for the card's revision and shows a failed send without losing it", async () => {
  const respond = vi.fn().mockResolvedValueOnce({ kind: "delivery_unknown" }).mockResolvedValueOnce({ kind: "accepted" });
  const ui = new AgentCardsUi({ respond, sendPrivate: vi.fn() });
  const choices = card.blocks[0];
  if (choices?.type !== "choices") throw new Error("expected the choices block");
  ui.choose(view, choices, "a");
  ui.choose(view, choices, "b");
  ui.choose(view, choices, "a");
  await ui.submit(view, "submit");
  expect(respond).toHaveBeenCalledWith({ cardId: "lunch", revision: 1, actionId: "submit", values: { answer: ["b"] } });
  expect(ui.draft(view)).toEqual({ values: { answer: ["b"] }, sending: false, failed: true });
  await ui.submit(view, "submit");
  expect(ui.draft(view).failed).toBe(false);
  expect(ui.draft({ ...view, card: { ...card, revision: 2 } })).toEqual({ values: {}, sending: false, failed: false });
});

it("dismisses one revision, keeps a reply draft until it sends and counts a timer down", async () => {
  const sendPrivate = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ kind: "accepted" });
  const ui = new AgentCardsUi({ respond: vi.fn(), sendPrivate });
  ui.dismiss(view);
  expect(ui.visible([view, { ...view, card: { ...card, revision: 2 } }])).toHaveLength(1);

  ui.setReply("agent", "  thanks ");
  await ui.sendReply("agent");
  expect(ui.reply("agent")).toEqual({ text: "  thanks ", failed: true });
  await ui.sendReply("agent");
  expect(sendPrivate).toHaveBeenLastCalledWith({ toParticipantId: "agent", text: "thanks" });
  expect(ui.reply("agent")).toEqual({ text: "", failed: false });

  vi.useFakeTimers({ now: Date.parse("2026-12-06T10:00:00.000Z") });
  const clock = new AgentCardsUi({ respond: vi.fn(), sendPrivate });
  const stop = clock.startClock();
  vi.advanceTimersByTime(1_000);
  expect(clock.timerText("2026-12-06T10:01:05.000Z", "Closes in")).toBe("Closes in 1:04");
  stop();
  vi.useRealTimers();
});
