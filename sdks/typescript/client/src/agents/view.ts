import type { AgentCard, AgentCardInputBlock, AgentCardResponse, AgentCardResponseValues, AgentPrivateMessage, AgentsSnapshot } from "./types";

type Person = { readonly participantId: string; readonly displayName: string };

/** What a person's call UI shows for one card. Web and React Native render the same view. */
export type AgentCardView = {
  readonly card: AgentCard;
  readonly agentName: string;
  /** The card is addressed to this person alone rather than to the room. */
  readonly onlyYou: boolean;
  /** This person's answer to the card's last open revision. */
  readonly answer: AgentCardResponse | null;
  readonly canAnswer: boolean;
};

/** One private conversation between this person and an Agent, oldest message first. */
export type AgentConversationView = { readonly agentParticipantId: string; readonly agentName: string; readonly messages: readonly AgentPrivateMessage[] };

export function agentCardViews(agents: AgentsSnapshot, selfParticipantId: string | null, roster: readonly Person[]): readonly AgentCardView[] {
  const names = new Map(roster.map((person) => [person.participantId, person.displayName]));
  return agents.cards
    .filter((card) => card.senderParticipantId !== selfParticipantId)
    .map((card) => {
      const answer = agentCardAnswers(agents, card).find((response) => response.responderParticipantId === selfParticipantId) ?? null;
      return {
        card,
        agentName: names.get(card.senderParticipantId) ?? "Agent",
        onlyYou: card.audience?.length === 1 && card.audience[0] === selfParticipantId,
        answer,
        canAnswer: answer === null && mayAnswer(card, selfParticipantId),
      };
    });
}

function mayAnswer(card: AgentCard, selfParticipantId: string | null): boolean {
  if (selfParticipantId === null || card.state !== "open" || card.actions.length === 0) return false;
  return (card.responders ?? card.audience ?? [selfParticipantId]).includes(selfParticipantId);
}

/** A card's answers are the answers to its last open revision: the current one while it is open, the one it closed. */
export function agentCardAnswers(agents: AgentsSnapshot, card: AgentCard): readonly AgentCardResponse[] {
  return agents.responses.filter((response) => response.cardId === card.cardId && (card.state === "closed" || response.revision === card.revision));
}

export function agentConversations(agents: AgentsSnapshot, selfParticipantId: string | null, roster: readonly Person[]): readonly AgentConversationView[] {
  const names = new Map(roster.map((person) => [person.participantId, person.displayName]));
  const conversations = new Map<string, AgentPrivateMessage[]>();
  for (const message of agents.privateMessages) {
    const agent = message.fromParticipantId === selfParticipantId ? message.toParticipantId : message.fromParticipantId;
    conversations.set(agent, [...(conversations.get(agent) ?? []), message]);
  }
  return [...conversations].map(([agentParticipantId, messages]) => ({
    agentParticipantId,
    agentName: names.get(agentParticipantId) ?? messages.find((message) => message.fromParticipantId === agentParticipantId)?.displayName ?? "Agent",
    messages,
  }));
}

export function agentCardInputs(card: AgentCard): readonly AgentCardInputBlock[] {
  return card.blocks.filter((block): block is AgentCardInputBlock => block.type === "choices" || block.type === "short_text" || block.type === "rating");
}

/** Whether every required input has a value, so an action may send the answer. */
export function agentCardAnswerComplete(card: AgentCard, values: AgentCardResponseValues): boolean {
  return agentCardInputs(card).every((block) => {
    if (!block.required) return true;
    const value = values[block.id];
    if (Array.isArray(value)) return value.length > 0;
    return typeof value === "number" || (typeof value === "string" && value.trim() !== "");
  });
}

/** A readable form of an answer, for the "you answered" line. */
export function agentCardAnswerText(card: AgentCard, response: AgentCardResponse): string {
  return agentCardInputs(card)
    .flatMap((block) => {
      const value = response.values[block.id];
      if (value === undefined) return [];
      if (block.type === "choices" && Array.isArray(value)) return [value.map((id) => block.options.find((option) => option.id === id)?.label ?? id).join(", ")];
      if (block.type === "rating") return [`${String(value)} of ${block.scale}`];
      return [String(value)];
    })
    .join(" · ");
}
