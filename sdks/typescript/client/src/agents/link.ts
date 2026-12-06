import { exactObjectWithCorrelation } from "../generated/sync";
import type { AgentsReplica, AgentsReplicaPorts } from "./replica";
import type { AgentCardInput, AgentCardRespondResult, AgentCardResponseValues, AgentCardSendResult, AgentPrivateSendResult, AgentsSnapshot } from "./types";

export type AgentsLinkPorts = AgentsReplicaPorts & {
  /** The extension's codec refused a frame that waited for it: the connection should recover. */
  readonly invalid: () => void;
};

type Status = AgentsSnapshot["status"];
type Step = (replica: AgentsReplica) => void;
type LoadReplica = () => Promise<typeof import("./replica")>;

const snapshotOf = (status: Status): AgentsSnapshot => Object.freeze({ status, cards: [], responses: [], privateMessages: [] });
const unavailable = { kind: "unavailable" } as const;

function emptySnapshot(value: unknown): boolean {
  if (!exactObjectWithCorrelation(value, ["type", "cards", "responses", "private_messages"]) || value.type !== "agents_snapshot") return false;
  return [value.cards, value.responses, value.private_messages].every((list) => Array.isArray(list) && list.length === 0);
}

/**
 * The agents extension as a connection sees it. Most calls have no Agent, so Sync's snapshot after each welcome is empty and
 * this link only tracks the status. The codec and replica load the first time a card, message or command needs them;
 * frames that arrive meanwhile wait in order, and a disconnect drops them because the next welcome's snapshot replaces them.
 * If the code fails to load, for example in a tab left open across a deploy, agents stay unavailable for this session
 * and the call carries on without them.
 */
export class AgentsLink {
  readonly #ports: AgentsLinkPorts;
  readonly #loadReplica: LoadReplica;
  readonly #listeners = new Set<() => void>();
  #replica: AgentsReplica | null = null;
  #loading: Promise<AgentsReplica | null> | null = null;
  #failed = false;
  #waiting: Step[] = [];
  #snapshot = snapshotOf("connecting");

  constructor(ports: AgentsLinkPorts, loadReplica: LoadReplica = () => import("./replica")) {
    this.#ports = ports;
    this.#loadReplica = loadReplica;
  }

  getSnapshot = (): AgentsSnapshot => this.#replica?.getSnapshot() ?? this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  welcomed(negotiated: boolean): void {
    this.#step(
      (replica) => replica.welcomed(negotiated),
      () => {
        if (!negotiated) this.#publish("unavailable");
      },
    );
  }

  disconnected(terminal: boolean): void {
    this.#waiting = [];
    this.#step(
      (replica) => replica.disconnected(terminal),
      () => this.#publish(terminal ? "unavailable" : "connecting"),
    );
  }

  receive(wire: unknown): void {
    if (this.#replica) return this.#replica.receive(wire);
    if (this.#failed) return;
    if (!this.#loading && emptySnapshot(wire)) return this.#publish("ready");
    this.#waiting.push((replica) => replica.receive(wire));
    void this.#load();
  }

  sendCard(card: AgentCardInput): Promise<AgentCardSendResult> {
    return this.#load().then((replica) => replica?.sendCard(card) ?? unavailable);
  }

  respond(input: { readonly cardId: string; readonly revision: number; readonly actionId: string; readonly values: AgentCardResponseValues }): Promise<AgentCardRespondResult> {
    return this.#load().then((replica) => replica?.respond(input) ?? unavailable);
  }

  sendPrivate(input: { readonly toParticipantId: string; readonly text: string }): Promise<AgentPrivateSendResult> {
    return this.#load().then((replica) => replica?.sendPrivate(input) ?? unavailable);
  }

  #step(onReplica: Step, local: () => void): void {
    if (this.#replica) onReplica(this.#replica);
    else if (this.#loading) this.#waiting.push(onReplica);
    else local();
  }

  #load(): Promise<AgentsReplica | null> {
    if (this.#failed) return Promise.resolve(null);
    this.#loading ??= this.#loadReplica().then(
      ({ AgentsReplica }) => this.#start(new AgentsReplica(this.#ports, this.#snapshot.status)),
      (error: unknown) => {
        console.warn("chalk.agents.load_failed", error);
        this.#failed = true;
        this.#loading = null;
        this.#waiting = [];
        this.#publish("unavailable");
        return null;
      },
    );
    return this.#loading;
  }

  #start(replica: AgentsReplica): AgentsReplica {
    this.#replica = replica;
    replica.subscribe(() => this.#notify());
    const waiting = this.#waiting;
    this.#waiting = [];
    try {
      for (const step of waiting) step(replica);
    } catch {
      this.#ports.invalid();
    }
    this.#notify();
    return replica;
  }

  #publish(requested: Status): void {
    const status = this.#failed ? "unavailable" : requested;
    if (this.#snapshot.status === status) return;
    this.#snapshot = snapshotOf(status);
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}
