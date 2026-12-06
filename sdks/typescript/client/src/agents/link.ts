import type { AgentsReplica, AgentsReplicaPorts } from "./replica";
import type { AgentCardInput, AgentCardRespondResult, AgentCardResponseValues, AgentCardSendResult, AgentPrivateSendResult, AgentsSnapshot } from "./types";

export type AgentsLinkPorts = AgentsReplicaPorts & {
  /** The extension's codec refused a frame that waited for it: the connection should recover. */
  readonly invalid: () => void;
};

export type AgentsLink = {
  readonly getSnapshot: () => AgentsSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly welcomed: (negotiated: boolean) => void;
  readonly disconnected: (terminal: boolean) => void;
  readonly receive: (wire: unknown) => void;
  readonly sendCard: (card: AgentCardInput) => Promise<AgentCardSendResult>;
  readonly respond: (input: { readonly cardId: string; readonly revision: number; readonly actionId: string; readonly values: AgentCardResponseValues }) => Promise<AgentCardRespondResult>;
  readonly sendPrivate: (input: { readonly toParticipantId: string; readonly text: string }) => Promise<AgentPrivateSendResult>;
};

type LoadReplica = () => Promise<typeof import("./replica")>;

const unavailable = { kind: "unavailable" } as const;

/** The agents state of a connection that has not heard from Sync yet. */
export const connectingAgents: AgentsSnapshot = Object.freeze({ status: "connecting", cards: [], responses: [], privateMessages: [] });

/**
 * The agents extension as a connection sees it. The codec and replica load with the first welcome or command, so the
 * call's first bundle carries only this. Steps that arrive meanwhile apply in order once it loads, and a disconnect drops
 * them because the next welcome replaces them. If the code fails to load, for example in a tab left open across a deploy,
 * agents stay unavailable for this session and the call carries on without them.
 */
export function createAgentsLink(ports: AgentsLinkPorts, loadReplica: LoadReplica = () => import("./replica")): AgentsLink {
  const listeners = new Set<() => void>();
  let replica: AgentsReplica | null = null;
  let loading: Promise<AgentsReplica | null> | null = null;
  let generation = 0;
  let snapshot = connectingAgents;

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const markUnavailable = () => {
    if (snapshot.status === "unavailable") return;
    snapshot = Object.freeze({ ...snapshot, status: "unavailable" });
    notify();
  };
  const load = (): Promise<AgentsReplica | null> =>
    (loading ??= loadReplica().then(
      (module) => {
        const loaded = new module.AgentsReplica(ports, snapshot.status);
        replica = loaded;
        loaded.subscribe(notify);
        notify();
        return loaded;
      },
      (error: unknown) => {
        console.warn("chalk.agents.load_failed", error);
        markUnavailable();
        return null;
      },
    ));
  const step = (run: (replica: AgentsReplica) => void): void => {
    if (replica) return run(replica);
    const current = generation;
    void load().then((loaded) => {
      if (!loaded || current !== generation) return;
      try {
        run(loaded);
      } catch {
        ports.invalid();
      }
    });
  };

  return {
    getSnapshot: () => replica?.getSnapshot() ?? snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    welcomed: (negotiated) => step((loaded) => loaded.welcomed(negotiated)),
    disconnected: (terminal) => {
      generation += 1;
      if (replica) replica.disconnected(terminal);
      else if (terminal) markUnavailable();
    },
    receive: (wire) => step((loaded) => loaded.receive(wire)),
    sendCard: (card) => load().then((loaded) => loaded?.sendCard(card) ?? unavailable),
    respond: (input) => load().then((loaded) => loaded?.respond(input) ?? unavailable),
    sendPrivate: (input) => load().then((loaded) => loaded?.sendPrivate(input) ?? unavailable),
  };
}
