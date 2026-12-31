import { agentCardViews, agentConversations, canDrawWhiteboard, type AgentCardView, type AgentConversationView, type Capability, type SpaceClient, type SpaceSnapshot } from "@q9labsai/chalk-client";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { useSpaceClient } from "../context/space-client-context";

function useSpaceSlice<TSlice extends keyof SpaceSnapshot>(slice: TSlice): SpaceSnapshot[TSlice] {
  const client = useSpaceClient();
  const subscribe = useCallback((listener: () => void) => client.subscribe(listener), [client]);
  const getSnapshot = useCallback(() => client.getSnapshot()[slice], [client, slice]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useConnection(): SpaceSnapshot["connection"] {
  return useSpaceSlice("connection");
}

export function useSelf(): SpaceSnapshot["self"] {
  return useSpaceSlice("self");
}

export function useParticipants(): SpaceSnapshot["participants"] {
  return useSpaceSlice("participants");
}

export function useMedia(): SpaceSnapshot["media"] {
  return useSpaceSlice("media");
}

export function useChat(): SpaceSnapshot["chat"] {
  return useSpaceSlice("chat");
}

export function useReactions(): SpaceSnapshot["reactions"] {
  return useSpaceSlice("reactions");
}

export function useRecording(): SpaceSnapshot["recording"] {
  return useSpaceSlice("recording");
}

export function useWhiteboard(): SpaceSnapshot["whiteboard"] {
  return useSpaceSlice("whiteboard");
}

export function usePresenting(): SpaceSnapshot["presenting"] {
  return useSpaceSlice("presenting");
}

export function useCan(capability: Capability): boolean {
  return useSelf().can(capability);
}

/** Whether this person can draw on the board, with the same policy fallback as web. */
export function useCanDrawWhiteboard(): boolean {
  return canDrawWhiteboard(useWhiteboard(), useCan("drawWhiteboard"));
}

export type UseAgentsResult = {
  readonly cards: readonly AgentCardView[];
  readonly conversations: readonly AgentConversationView[];
  readonly respond: SpaceClient["agents"]["respond"];
  readonly sendPrivate: SpaceClient["agents"]["sendPrivate"];
};

/** Agent cards and private messages this person may see, in the same view as web. */
export function useAgents(): UseAgentsResult {
  const agents = useSpaceSlice("agents");
  const self = useSelf();
  const { roster } = useParticipants();
  const client = useSpaceClient();
  return useMemo(() => ({ cards: agentCardViews(agents, self.participantId, roster), conversations: agentConversations(agents, self.participantId, roster), respond: client.agents.respond, sendPrivate: client.agents.sendPrivate }), [agents, client, roster, self.participantId]);
}
