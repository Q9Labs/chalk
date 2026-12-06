"use client";

import { agentCardViews, agentConversations, type AgentCardView, type AgentConversationView, type SpaceClient } from "@q9labsai/chalk-client";
import { useMemo } from "react";

import { useAgentsSlice, useParticipants, useSelf, useSpaceClient } from "./hooks";

export type UseAgentsResult = {
  /** Cards from Agents this person may see, oldest first. */
  readonly cards: readonly AgentCardView[];
  /** This person's private conversations with Agents. Nobody else sees them. */
  readonly conversations: readonly AgentConversationView[];
  readonly respond: SpaceClient["agents"]["respond"];
  readonly sendPrivate: SpaceClient["agents"]["sendPrivate"];
};

export function useAgents(): UseAgentsResult {
  const agents = useAgentsSlice();
  const self = useSelf();
  const { roster } = useParticipants();
  const client = useSpaceClient();
  return useMemo(() => ({ cards: agentCardViews(agents, self.participantId, roster), conversations: agentConversations(agents, self.participantId, roster), respond: client.agents.respond, sendPrivate: client.agents.sendPrivate }), [agents, client, roster, self.participantId]);
}
