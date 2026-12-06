import { expect, it, vi } from "vitest";
import { createAgentsLink } from "./link";

const card = (revision: number) => ({ card_id: "lunch", revision, title: "Lunch" });

const missingChunk = () => Promise.reject(new Error("Failed to fetch dynamically imported module: /assets/replica-old.js"));

it("keeps the call when the agents code fails to load: agents turn unavailable and Sync is never restarted", async () => {
  const warnings: unknown[] = [];
  const warn = vi.spyOn(console, "warn").mockImplementation((event: unknown) => void warnings.push(event));
  const sent: string[] = [];
  let recoveries = 0;
  const agents = createAgentsLink({ send: (wire) => sent.push(wire) > 0, requestId: () => "request", messageId: () => "message", invalid: () => (recoveries += 1) }, missingChunk);
  agents.welcomed(true);

  agents.receive({ type: "agents_snapshot", cards: [card(1)], responses: [], private_messages: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  agents.receive({ type: "agent_card", card: card(2) });
  agents.disconnected(false);
  agents.welcomed(true);
  agents.receive({ type: "agents_snapshot", cards: [card(1)], responses: [], private_messages: [] });

  expect(recoveries).toBe(0);
  expect(agents.getSnapshot()).toEqual({ status: "unavailable", cards: [], responses: [], privateMessages: [] });
  expect(await agents.respond({ cardId: "lunch", revision: 1, actionId: "submit", values: {} })).toEqual({ kind: "unavailable" });
  expect(await agents.sendPrivate({ toParticipantId: "agent", text: "hi" })).toEqual({ kind: "unavailable" });
  expect(sent).toEqual([]);
  expect(warnings).toEqual(["chalk.agents.load_failed"]);
  warn.mockRestore();
});
