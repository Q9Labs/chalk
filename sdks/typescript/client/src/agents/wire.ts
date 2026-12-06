import type { Schema } from "effect";
import type { AgentCardBlockSchema, AgentCardInputSchema, AgentCardResponseSchema, AgentCardSchema, AgentPrivateMessageSchema } from "../generated/sync";
import type { AgentCard, AgentCardBlock, AgentCardInput, AgentCardResponse, AgentPrivateMessage } from "./types";

type WireBlock = Schema.Schema.Type<typeof AgentCardBlockSchema>;
type WireCardInput = Schema.Schema.Type<typeof AgentCardInputSchema>;

/** The wire is snake_case and the SDK camelCase; only these fields differ. */
function blockFromWire(block: WireBlock): AgentCardBlock {
  switch (block.type) {
    case "timer": {
      const { ends_at, ...rest } = block;
      return { ...rest, endsAt: ends_at };
    }
    case "image": {
      const { attachment_id, ...rest } = block;
      return { ...rest, attachmentId: attachment_id };
    }
    case "short_text": {
      const { max_length, ...rest } = block;
      return { ...rest, maxLength: max_length };
    }
    case "rating": {
      const { low_label, high_label, ...rest } = block;
      return { ...rest, ...(low_label === undefined ? {} : { lowLabel: low_label }), ...(high_label === undefined ? {} : { highLabel: high_label }) };
    }
    default:
      return block;
  }
}

function blockToWire(block: AgentCardBlock): WireBlock {
  switch (block.type) {
    case "timer": {
      const { endsAt, ...rest } = block;
      return { ...rest, ends_at: endsAt };
    }
    case "image": {
      const { attachmentId, ...rest } = block;
      return { ...rest, attachment_id: attachmentId };
    }
    case "short_text": {
      const { maxLength, ...rest } = block;
      return { ...rest, max_length: maxLength };
    }
    case "rating": {
      const { lowLabel, highLabel, ...rest } = block;
      return { ...rest, ...(lowLabel === undefined ? {} : { low_label: lowLabel }), ...(highLabel === undefined ? {} : { high_label: highLabel }) };
    }
    default:
      return block;
  }
}

export function cardInputToWire(card: AgentCardInput): WireCardInput {
  return {
    card_id: card.cardId,
    revision: card.revision,
    state: card.state,
    audience: card.audience,
    responders: card.responders,
    ...(card.title === undefined ? {} : { title: card.title }),
    blocks: card.blocks.map(blockToWire),
    actions: card.actions,
  };
}

export function cardFromWire(card: Schema.Schema.Type<typeof AgentCardSchema>): AgentCard {
  return {
    cardId: card.card_id,
    revision: card.revision,
    state: card.state,
    audience: card.audience,
    responders: card.responders,
    ...(card.title === undefined ? {} : { title: card.title }),
    blocks: card.blocks.map(blockFromWire),
    actions: card.actions,
    senderParticipantId: card.sender_participant_id,
    createdAt: card.created_at,
    updatedAt: card.updated_at,
  };
}

export function responseFromWire(response: Schema.Schema.Type<typeof AgentCardResponseSchema>): AgentCardResponse {
  return {
    cardId: response.card_id,
    revision: response.revision,
    responderParticipantId: response.responder_participant_id,
    actionId: response.action_id,
    values: response.values,
    createdAt: response.created_at,
  };
}

export function privateMessageFromWire(message: Schema.Schema.Type<typeof AgentPrivateMessageSchema>): AgentPrivateMessage {
  return {
    messageId: message.message_id,
    clientMessageId: message.client_message_id,
    fromParticipantId: message.from_participant_id,
    toParticipantId: message.to_participant_id,
    displayName: message.display_name,
    text: message.text,
    createdAt: message.created_at,
  };
}
