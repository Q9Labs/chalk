import type { SyncV1ClientFrame, SyncV1ServerFrame } from "../generated/sync";
import type { AgentCard, AgentCardInput, AgentCardRespondResult, AgentCardResponse, AgentCardResponseValues, AgentCardSendResult, AgentPrivateMessage, AgentPrivateSendResult, AgentsSnapshot } from "./types";
import { cardFromWire, cardInputToWire, privateMessageFromWire, responseFromWire } from "./wire";

const AGENT_FRAME_TYPES = ["agents_snapshot", "agent_card", "agent_card_revoked", "agent_card_response", "agent_private_message", "agent_card_send_result", "agent_card_respond_result", "agent_private_send_result"] as const;
export type AgentsServerFrame = Extract<SyncV1ServerFrame, { readonly type: (typeof AGENT_FRAME_TYPES)[number] }>;
type ResultFrame = Extract<AgentsServerFrame, { readonly request_id: string }>;
type Settle = (frame: ResultFrame | null) => void;
type Pending = { readonly settle: Settle; readonly timeout: ReturnType<typeof setTimeout> };

const RESULT_TIMEOUT_MS = 10_000;
const unknownResult = { kind: "delivery_unknown" } as const;
const unavailable = { kind: "unavailable" } as const;

export function isAgentsServerFrame(frame: SyncV1ServerFrame): frame is AgentsServerFrame {
  return AGENT_FRAME_TYPES.some((type) => type === frame.type);
}

export type AgentsReplicaPorts = {
  /** Sends a frame when this connection is live and negotiated the extension; false when it could not. */
  readonly send: (frame: SyncV1ClientFrame) => boolean;
  readonly requestId: () => string;
  readonly messageId: () => string;
};

/**
 * One connection's view of the agents extension. Sync sends a replacing snapshot after every welcome, then folds cards by id
 * and revision, responses by card, revision and responder, and private messages by id, so a reconnect converges without
 * client bookkeeping. A card keeps the answers to its last open revision: an open replacement drops earlier answers, as
 * Sync does, and a close keeps them.
 */
export class AgentsReplica {
  readonly #ports: AgentsReplicaPorts;
  readonly #listeners = new Set<() => void>();
  readonly #pending = new Map<string, Pending>();
  readonly #cards = new Map<string, AgentCard>();
  readonly #responses = new Map<string, AgentCardResponse>();
  readonly #privateMessages = new Map<string, AgentPrivateMessage>();
  #status: AgentsSnapshot["status"] = "connecting";
  #snapshot: AgentsSnapshot = { status: "connecting", cards: [], responses: [], privateMessages: [] };

  constructor(ports: AgentsReplicaPorts) {
    this.#ports = ports;
  }

  getSnapshot = (): AgentsSnapshot => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** A welcome arrived. Without the extension the state empties; with it, the snapshot that follows replaces it. */
  welcomed(negotiated: boolean): void {
    if (negotiated) return;
    this.#clear();
    this.#publish("unavailable");
  }

  disconnected(terminal: boolean): void {
    for (const id of [...this.#pending.keys()]) this.#settle(id, null);
    const status = terminal ? "unavailable" : "connecting";
    if (this.#status === status && (!terminal || this.#cards.size + this.#privateMessages.size === 0)) return;
    if (terminal) this.#clear();
    this.#publish(status);
  }

  receive(frame: AgentsServerFrame): void {
    if (!("request_id" in frame)) {
      this.#fold(frame);
      this.#publish(frame.type === "agents_snapshot" ? "ready" : this.#status);
      return;
    }
    this.#settle(frame.request_id, frame);
  }

  #fold(frame: Exclude<AgentsServerFrame, ResultFrame>): void {
    switch (frame.type) {
      case "agents_snapshot":
        this.#replace(frame);
        return;
      case "agent_card":
        if ((this.#cards.get(frame.card.card_id)?.revision ?? 0) <= frame.card.revision) this.#putCard(cardFromWire(frame.card));
        return;
      case "agent_card_revoked":
        this.#cards.delete(frame.card_id);
        this.#dropAnswers(frame.card_id, Number.POSITIVE_INFINITY);
        return;
      case "agent_card_response":
        this.#putResponse(responseFromWire(frame.response));
        return;
      case "agent_private_message":
        this.#privateMessages.set(frame.message.message_id, privateMessageFromWire(frame.message));
    }
  }

  /** Shows a card, or replaces it with a higher revision. Only an Agent participant may send cards. */
  sendCard(card: AgentCardInput): Promise<AgentCardSendResult> {
    return this.#request(
      (requestId) => ({ type: "agent_card_send", request_id: requestId, card: cardInputToWire(card) }),
      (frame): AgentCardSendResult | null => {
        if (frame.type !== "agent_card_send_result") return null;
        return frame.outcome === "accepted" ? { kind: "accepted", cardId: frame.card_id, revision: frame.revision } : { kind: "rejected", reason: frame.error_code };
      },
    );
  }

  /** Answers the card's current revision through one of its actions. A participant answers a revision once. */
  respond(input: { readonly cardId: string; readonly revision: number; readonly actionId: string; readonly values: AgentCardResponseValues }): Promise<AgentCardRespondResult> {
    return this.#request(
      (requestId) => ({ type: "agent_card_respond", request_id: requestId, card_id: input.cardId, revision: input.revision, action_id: input.actionId, values: input.values }),
      (frame): AgentCardRespondResult | null => {
        if (frame.type !== "agent_card_respond_result") return null;
        return frame.outcome === "accepted" ? { kind: "accepted" } : { kind: "rejected", reason: frame.error_code };
      },
    );
  }

  /** Sends a message only the other participant sees. One side must be an Agent. */
  sendPrivate(input: { readonly toParticipantId: string; readonly text: string }): Promise<AgentPrivateSendResult> {
    const clientMessageId = this.#ports.messageId();
    return this.#request(
      (requestId) => ({ type: "agent_private_send", request_id: requestId, client_message_id: clientMessageId, to_participant_id: input.toParticipantId, text: input.text }),
      (frame): AgentPrivateSendResult | null => {
        if (frame.type !== "agent_private_send_result") return null;
        if (frame.outcome === "rejected") return { kind: "rejected", reason: frame.error_code };
        const message = privateMessageFromWire(frame.message);
        this.#privateMessages.set(message.messageId, message);
        this.#publish();
        return { kind: "accepted", message };
      },
    );
  }

  #request<T>(frame: (requestId: string) => SyncV1ClientFrame, result: (frame: ResultFrame) => T | null): Promise<T | typeof unknownResult | typeof unavailable> {
    if (this.#status !== "ready") return Promise.resolve(unavailable);
    const requestId = this.#ports.requestId();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.#settle(requestId, null), RESULT_TIMEOUT_MS);
      this.#pending.set(requestId, { settle: (reply) => resolve((reply && result(reply)) ?? unknownResult), timeout });
      try {
        if (!this.#ports.send(frame(requestId))) this.#settle(requestId, null);
      } catch (error) {
        // The frame failed the contract before it left, so nothing was delivered: report why instead of a lost delivery.
        clearTimeout(timeout);
        this.#pending.delete(requestId);
        reject(error);
      }
    });
  }

  #settle(requestId: string, frame: ResultFrame | null): void {
    const pending = this.#pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.#pending.delete(requestId);
    pending.settle(frame);
  }

  #replace(snapshot: Extract<AgentsServerFrame, { readonly type: "agents_snapshot" }>): void {
    this.#clear();
    for (const card of snapshot.cards) this.#cards.set(card.card_id, cardFromWire(card));
    for (const response of snapshot.responses) this.#putResponse(responseFromWire(response));
    for (const message of snapshot.private_messages) this.#privateMessages.set(message.message_id, privateMessageFromWire(message));
  }

  /** An open revision asks afresh, so the answers to earlier revisions stop counting; a close keeps them. */
  #putCard(card: AgentCard): void {
    this.#cards.set(card.cardId, card);
    if (card.state === "open") this.#dropAnswers(card.cardId, card.revision);
  }

  #dropAnswers(cardId: string, beforeRevision: number): void {
    for (const [key, response] of this.#responses) if (response.cardId === cardId && response.revision < beforeRevision) this.#responses.delete(key);
  }

  #putResponse(response: AgentCardResponse): void {
    const card = this.#cards.get(response.cardId);
    if (card?.state === "open" && response.revision < card.revision) return;
    this.#responses.set(`${response.cardId}\u0000${response.revision}\u0000${response.responderParticipantId}`, response);
  }

  #clear(): void {
    this.#cards.clear();
    this.#responses.clear();
    this.#privateMessages.clear();
  }

  #publish(status: AgentsSnapshot["status"] = this.#status): void {
    this.#status = status;
    this.#snapshot = Object.freeze({
      status,
      cards: [...this.#cards.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      responses: [...this.#responses.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      privateMessages: [...this.#privateMessages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    });
    for (const listener of this.#listeners) listener();
  }
}
