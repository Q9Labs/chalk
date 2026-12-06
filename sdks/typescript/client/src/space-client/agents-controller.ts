import { Effect, type Scope } from "effect";
import type { ConnectionLifecycleCapability, ConnectionPorts } from "../connection";
import type { AgentsReplica } from "../agents/replica";
import type { AgentCardInput, AgentCardRespondResult, AgentCardResponseValues, AgentCardSendResult, AgentPrivateSendResult, AgentsSnapshot } from "../agents/types";
import { SpaceStore } from "./store";
import { foreign, normalizeClientError, type ClientEffect } from "./errors";

export type AgentsControllerEffects = {
  /** Shows a card, or a new revision of it, to its audience. Only an Agent participant may send cards. */
  readonly sendCard: (card: AgentCardInput) => ClientEffect<AgentCardSendResult>;
  /** Answers a card's current revision through one of its actions. */
  readonly respond: (input: { readonly cardId: string; readonly revision: number; readonly actionId: string; readonly values: AgentCardResponseValues }) => ClientEffect<AgentCardRespondResult>;
  /** Sends a message only `toParticipantId` sees. One of the two participants must be an Agent. */
  readonly sendPrivate: (input: { readonly toParticipantId: string; readonly text: string }) => ClientEffect<AgentPrivateSendResult>;
  readonly dispose: () => void;
};

type Unavailable = { readonly kind: "unavailable" };
const unavailable: Unavailable = { kind: "unavailable" };
const EMPTY: AgentsSnapshot = Object.freeze({ status: "connecting", cards: Object.freeze([]), responses: Object.freeze([]), privateMessages: Object.freeze([]) });

/** Mirrors the live Sync connection's agents replica into the `agents` slice and runs its commands. */
export const makeAgentsController = (connection: ConnectionLifecycleCapability, store: SpaceStore): Effect.Effect<AgentsControllerEffects, never, Scope.Scope> =>
  Effect.gen(function* () {
    let unsubscribeReplica: (() => void) | null = null;
    const bind = (ports: ConnectionPorts | null) => {
      unsubscribeReplica?.();
      const replica = ports?.sync.agents ?? null;
      unsubscribeReplica = replica ? replica.subscribe(() => store.update("agents", replica.getSnapshot())) : null;
      store.update("agents", replica?.getSnapshot() ?? EMPTY);
    };
    const unsubscribeConnection = connection.subscribePorts(bind);
    const dispose = () => {
      unsubscribeConnection();
      bind(null);
    };
    yield* Effect.addFinalizer(() => Effect.sync(dispose));
    const command = <A>(operation: (replica: AgentsReplica) => Promise<A>): ClientEffect<A | Unavailable> =>
      connection.runCommand(({ sync }) => foreign((): Promise<A | Unavailable> => (sync.agents ? operation(sync.agents) : Promise.resolve(unavailable)))).pipe(Effect.mapError(normalizeClientError));
    return {
      sendCard: (card) => command((replica) => replica.sendCard(card)),
      respond: (input) => command((replica) => replica.respond(input)),
      sendPrivate: (input) => command((replica) => replica.sendPrivate(input)),
      dispose,
    };
  });
