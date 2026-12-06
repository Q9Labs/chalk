import type { Schema } from "effect";
import type { AgentErrorCodeSchema } from "../generated/sync";

export type AgentErrorCode = Schema.Schema.Type<typeof AgentErrorCodeSchema>;

export type AgentCardAction = { readonly id: string; readonly label: string; readonly style: "primary" | "secondary" | "danger" };
export type AgentCardChoiceOption = { readonly id: string; readonly label: string };

/** One piece of a card. `choices`, `short_text` and `rating` are inputs: a responder fills them before pressing an action. */
export type AgentCardBlock =
  | { readonly type: "text"; readonly text: string; readonly tone?: "default" | "muted" | "heading" }
  | { readonly type: "list"; readonly style: "bullet" | "number"; readonly items: readonly string[] }
  | { readonly type: "code"; readonly code: string; readonly language?: string }
  | { readonly type: "timer"; readonly endsAt: string; readonly label?: string }
  | { readonly type: "image"; readonly attachmentId: string; readonly alt: string }
  | { readonly type: "choices"; readonly id: string; readonly label?: string; readonly options: readonly AgentCardChoiceOption[]; readonly multiple: boolean; readonly required: boolean }
  | { readonly type: "short_text"; readonly id: string; readonly label: string; readonly placeholder?: string; readonly maxLength: number; readonly required: boolean }
  | { readonly type: "rating"; readonly id: string; readonly label: string; readonly scale: number; readonly lowLabel?: string; readonly highLabel?: string; readonly required: boolean };

export type AgentCardInputBlock = Extract<AgentCardBlock, { readonly type: "choices" | "short_text" | "rating" }>;

/**
 * What an Agent sends. A null `audience` shows the card to everyone in the Episode; a null `responders` lets the whole
 * audience answer. Each change is a new `revision`; a revision that removes a viewer revokes the card for them.
 */
export type AgentCardInput = {
  readonly cardId: string;
  readonly revision: number;
  readonly state: "open" | "closed";
  readonly audience: readonly string[] | null;
  readonly responders: readonly string[] | null;
  readonly title?: string;
  readonly blocks: readonly AgentCardBlock[];
  readonly actions: readonly AgentCardAction[];
};

export type AgentCard = AgentCardInput & { readonly senderParticipantId: string; readonly createdAt: string; readonly updatedAt: string };

/** Choices answer with the chosen option ids, short text with a string and rating with a number from 1 to its scale. */
export type AgentCardResponseValue = string | readonly string[] | number;
export type AgentCardResponseValues = Readonly<Record<string, AgentCardResponseValue>>;

/** Only the card's sender and the responder ever receive a response. */
export type AgentCardResponse = {
  readonly cardId: string;
  readonly revision: number;
  readonly responderParticipantId: string;
  readonly actionId: string;
  readonly values: AgentCardResponseValues;
  readonly createdAt: string;
};

/** A message between one person and one Agent. Nobody else receives it: not the host, chat, exports or webhooks. */
export type AgentPrivateMessage = {
  readonly messageId: string;
  readonly clientMessageId: string;
  readonly fromParticipantId: string;
  readonly toParticipantId: string;
  readonly displayName: string;
  readonly text: string;
  readonly createdAt: string;
};

export type AgentsSnapshot = {
  /** `ready` once Sync sent this connection's snapshot; `unavailable` when Sync does not offer agents. */
  readonly status: "connecting" | "ready" | "unavailable";
  /** Cards this participant may see, oldest first. */
  readonly cards: readonly AgentCard[];
  /** Responses this participant may see: their own, or all of them on the cards they sent. */
  readonly responses: readonly AgentCardResponse[];
  readonly privateMessages: readonly AgentPrivateMessage[];
};

type NotDelivered = { readonly kind: "rejected"; readonly reason: AgentErrorCode } | { readonly kind: "delivery_unknown" } | { readonly kind: "unavailable" };
export type AgentCardSendResult = { readonly kind: "accepted"; readonly cardId: string; readonly revision: number; readonly unsupportedParticipantIds: readonly string[] } | NotDelivered;
export type AgentCardRespondResult = { readonly kind: "accepted" } | NotDelivered;
export type AgentPrivateSendResult = { readonly kind: "accepted"; readonly message: AgentPrivateMessage; readonly recipientUnsupported: boolean } | NotDelivered;
export type AgentCommandResult = AgentCardSendResult | AgentCardRespondResult | AgentPrivateSendResult;
