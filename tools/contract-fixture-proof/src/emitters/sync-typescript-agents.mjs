// @ts-check

/**
 * The part of the Sync contract's `agents` section these emitters read.
 * @typedef {{ readonly type: string, readonly exactFields?: readonly string[], readonly acceptedFields?: readonly string[], readonly rejectedFields?: readonly string[] }} AgentsFrame
 * @typedef {{
 *   readonly id: { readonly pattern: string },
 *   readonly errorCodes: readonly string[],
 *   readonly clientFrames: Readonly<Record<string, AgentsFrame>>,
 *   readonly serverFrames: Readonly<Record<string, AgentsFrame>>,
 *   readonly card: {
 *     readonly fields: { readonly state: readonly string[] },
 *     readonly action: { readonly fields: { readonly style: readonly string[] } },
 *     readonly blocks: {
 *       readonly text: { readonly fields: { readonly tone: { readonly enum: readonly string[] } } },
 *       readonly list: { readonly fields: { readonly style: readonly string[] } },
 *     },
 *   },
 * }} AgentsContract
 */

/**
 * Exact-field checks for the agents client frames, from the contract.
 * @param {AgentsContract} agents
 */
export function agentsClientDecoderLines(agents) {
  return Object.values(agents.clientFrames).map((frame) => `    case '${frame.type}': return exactObject(value, ${JSON.stringify(frame.exactFields)});`);
}

/**
 * Exact-field checks for the agents server frames, from the contract.
 * @param {AgentsContract} agents
 */
export function agentsServerDecoderLines(agents) {
  const frames = Object.values(agents.serverFrames);
  /** @param {AgentsFrame} frame */
  const check = (frame) =>
    frame.exactFields
      ? `exactObjectWithCorrelation(value, ${JSON.stringify(frame.exactFields)})`
      : `value.outcome === 'accepted' ? exactObjectWithCorrelation(value, ${JSON.stringify(frame.acceptedFields)}) : value.outcome === 'rejected' && exactObjectWithCorrelation(value, ${JSON.stringify(frame.rejectedFields)})`;
  return [
    `const agentsServerFrameTypes = new Set(${JSON.stringify(frames.map((frame) => frame.type))});`,
    "function strictAgentsServerFrame(value: Record<string, unknown>): boolean {",
    "  switch (value.type) {",
    ...frames.map((frame) => `    case '${frame.type}': return ${check(frame)};`),
    "    default: return false;",
    "  }",
    "}",
  ];
}

/** @param {readonly string[]} values */
function literals(values) {
  return `Schema.Literals(${JSON.stringify(values)})`;
}

/**
 * Typed schemas for the agents extension. Sync validates every limit; these schemas give the SDK the shapes, the ids and
 * the closed enums so a frame that decodes is a well-formed card, response or private message.
 * @param {AgentsContract} agents
 */
export function agentsSchemaLines(agents) {
  const blocks = agents.card.blocks;
  const action = agents.card.action.fields;
  /** @param {string} schema */
  const optional = (schema) => `Schema.optionalKey(${schema})`;
  const card = agents.card.fields;
  return [
    `export const AgentIdSchema = Schema.String.check(Schema.isPattern(new RegExp(${JSON.stringify(agents.id.pattern)}, "u")));`,
    `export const AgentErrorCodeSchema = ${literals(agents.errorCodes)};`,
    `export const AgentCardActionSchema = Schema.Struct({ id: AgentIdSchema, label: Schema.String, style: ${literals(action.style)} });`,
    "export const AgentCardChoiceOptionSchema = Schema.Struct({ id: AgentIdSchema, label: Schema.String });",
    `export const AgentCardTextBlockSchema = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String, tone: ${optional(literals(blocks.text.fields.tone.enum))} });`,
    `export const AgentCardListBlockSchema = Schema.Struct({ type: Schema.Literal("list"), style: ${literals(blocks.list.fields.style)}, items: Schema.Array(Schema.String) });`,
    `export const AgentCardCodeBlockSchema = Schema.Struct({ type: Schema.Literal("code"), code: Schema.String, language: ${optional("Schema.String")} });`,
    `export const AgentCardTimerBlockSchema = Schema.Struct({ type: Schema.Literal("timer"), ends_at: Schema.String, label: ${optional("Schema.String")} });`,
    'export const AgentCardImageBlockSchema = Schema.Struct({ type: Schema.Literal("image"), attachment_id: UuidSchema, alt: Schema.String });',
    `export const AgentCardChoicesBlockSchema = Schema.Struct({ type: Schema.Literal("choices"), id: AgentIdSchema, label: ${optional("Schema.String")}, options: Schema.Array(AgentCardChoiceOptionSchema), multiple: Schema.Boolean, required: Schema.Boolean });`,
    `export const AgentCardShortTextBlockSchema = Schema.Struct({ type: Schema.Literal("short_text"), id: AgentIdSchema, label: Schema.String, placeholder: ${optional("Schema.String")}, max_length: PositiveIntegerSchema, required: Schema.Boolean });`,
    `export const AgentCardRatingBlockSchema = Schema.Struct({ type: Schema.Literal("rating"), id: AgentIdSchema, label: Schema.String, scale: PositiveIntegerSchema, low_label: ${optional("Schema.String")}, high_label: ${optional("Schema.String")}, required: Schema.Boolean });`,
    "export const AgentCardBlockSchema = Schema.Union([AgentCardTextBlockSchema, AgentCardListBlockSchema, AgentCardCodeBlockSchema, AgentCardTimerBlockSchema, AgentCardImageBlockSchema, AgentCardChoicesBlockSchema, AgentCardShortTextBlockSchema, AgentCardRatingBlockSchema]);",
    `const AgentCardInputFields = { card_id: AgentIdSchema, revision: PositiveIntegerSchema, state: ${literals(card.state)}, audience: Schema.NullOr(Schema.Array(UuidSchema)), responders: Schema.NullOr(Schema.Array(UuidSchema)), title: ${optional("Schema.String")}, blocks: Schema.Array(AgentCardBlockSchema), actions: Schema.Array(AgentCardActionSchema) };`,
    "/** What an Agent sends: the card without the fields Sync stamps. */",
    "export const AgentCardInputSchema = Schema.Struct(AgentCardInputFields);",
    "export const AgentCardSchema = Schema.Struct({ ...AgentCardInputFields, sender_participant_id: UuidSchema, created_at: Schema.String, updated_at: Schema.String });",
    "export const AgentCardResponseValueSchema = Schema.Union([Schema.String, Schema.Array(Schema.String), Schema.Number]);",
    "export const AgentCardResponseSchema = Schema.Struct({ card_id: AgentIdSchema, revision: PositiveIntegerSchema, responder_participant_id: UuidSchema, action_id: AgentIdSchema, values: Schema.Record(AgentIdSchema, AgentCardResponseValueSchema), created_at: Schema.String });",
    "export const AgentCardSendFrameSchema = Schema.Struct({ type: Schema.Literal('agent_card_send'), request_id: RequestIdSchema, card: AgentCardInputSchema });",
    "export const AgentCardRespondFrameSchema = Schema.Struct({ type: Schema.Literal('agent_card_respond'), request_id: RequestIdSchema, card_id: AgentIdSchema, revision: PositiveIntegerSchema, action_id: AgentIdSchema, values: Schema.Record(AgentIdSchema, AgentCardResponseValueSchema) });",
    "export const AgentPrivateMessageSchema = Schema.Struct({ message_id: UuidSchema, client_message_id: UuidSchema, from_participant_id: UuidSchema, to_participant_id: UuidSchema, display_name: Schema.String, text: Schema.String, created_at: Schema.String });",
    "export const AgentPrivateSendFrameSchema = Schema.Struct({ type: Schema.Literal('agent_private_send'), request_id: RequestIdSchema, client_message_id: UuidSchema, to_participant_id: UuidSchema, text: Schema.String });",
    "export const AgentPrivateMessageFrameSchema = Schema.Struct({ type: Schema.Literal('agent_private_message'), message: AgentPrivateMessageSchema, ...ServerCorrelationFields });",
    "export const AgentPrivateSendResultFrameSchema = Schema.Union([Schema.Struct({ type: Schema.Literal('agent_private_send_result'), request_id: RequestIdSchema, outcome: Schema.Literal('accepted'), message: AgentPrivateMessageSchema, recipient_unsupported: Schema.Boolean, ...ServerCorrelationFields }), Schema.Struct({ type: Schema.Literal('agent_private_send_result'), request_id: RequestIdSchema, outcome: Schema.Literal('rejected'), error_code: AgentErrorCodeSchema, ...ServerCorrelationFields })]);",
    "export const AgentCardsSnapshotFrameSchema = Schema.Struct({ type: Schema.Literal('agents_snapshot'), cards: Schema.Array(AgentCardSchema), responses: Schema.Array(AgentCardResponseSchema), private_messages: Schema.Array(AgentPrivateMessageSchema), ...ServerCorrelationFields });",
    "export const AgentCardFrameSchema = Schema.Struct({ type: Schema.Literal('agent_card'), card: AgentCardSchema, ...ServerCorrelationFields });",
    "export const AgentCardResponseFrameSchema = Schema.Struct({ type: Schema.Literal('agent_card_response'), response: AgentCardResponseSchema, ...ServerCorrelationFields });",
    "export const AgentCardRevokedFrameSchema = Schema.Struct({ type: Schema.Literal('agent_card_revoked'), card_id: AgentIdSchema, ...ServerCorrelationFields });",
    "export const AgentCardSendResultFrameSchema = Schema.Union([Schema.Struct({ type: Schema.Literal('agent_card_send_result'), request_id: RequestIdSchema, outcome: Schema.Literal('accepted'), card_id: AgentIdSchema, revision: PositiveIntegerSchema, unsupported_participant_ids: Schema.Array(UuidSchema), ...ServerCorrelationFields }), Schema.Struct({ type: Schema.Literal('agent_card_send_result'), request_id: RequestIdSchema, outcome: Schema.Literal('rejected'), card_id: Schema.NullOr(AgentIdSchema), revision: Schema.NullOr(PositiveIntegerSchema), error_code: AgentErrorCodeSchema, ...ServerCorrelationFields })]);",
    "export const AgentCardRespondResultFrameSchema = Schema.Union([Schema.Struct({ type: Schema.Literal('agent_card_respond_result'), request_id: RequestIdSchema, outcome: Schema.Literal('accepted'), ...ServerCorrelationFields }), Schema.Struct({ type: Schema.Literal('agent_card_respond_result'), request_id: RequestIdSchema, outcome: Schema.Literal('rejected'), error_code: AgentErrorCodeSchema, ...ServerCorrelationFields })]);",
  ];
}
