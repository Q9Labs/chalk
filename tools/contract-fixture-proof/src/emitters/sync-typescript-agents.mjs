// @ts-check

/** Generated strict decoder for the agents extension server frames. */
export function agentsServerDecoderLines() {
  return [
    "const agentsServerFrameTypes = new Set(['agents_snapshot', 'agent_private_message', 'agent_private_send_result', 'agent_card', 'agent_card_response', 'agent_card_revoked', 'agent_card_send_result', 'agent_card_respond_result']);",
    "function strictAgentsServerFrame(value: Record<string, unknown>): boolean {",
    "  switch (value.type) {",
    "    case 'agents_snapshot': return exactObjectWithCorrelation(value, ['type', 'cards', 'responses', 'private_messages']);",
    "    case 'agent_private_message': return exactObjectWithCorrelation(value, ['type', 'message']);",
    "    case 'agent_private_send_result': return value.outcome === 'accepted' ? exactObjectWithCorrelation(value, ['type', 'request_id', 'outcome', 'message', 'recipient_unsupported']) : value.outcome === 'rejected' && exactObjectWithCorrelation(value, ['type', 'request_id', 'outcome', 'error_code']);",
    "    case 'agent_card': return exactObjectWithCorrelation(value, ['type', 'card']);",
    "    case 'agent_card_response': return exactObjectWithCorrelation(value, ['type', 'response']);",
    "    case 'agent_card_revoked': return exactObjectWithCorrelation(value, ['type', 'card_id']);",
    "    case 'agent_card_send_result': return value.outcome === 'accepted' ? exactObjectWithCorrelation(value, ['type', 'request_id', 'outcome', 'card_id', 'revision', 'unsupported_participant_ids']) : value.outcome === 'rejected' && exactObjectWithCorrelation(value, ['type', 'request_id', 'outcome', 'card_id', 'revision', 'error_code']);",
    "    case 'agent_card_respond_result': return value.outcome === 'accepted' ? exactObjectWithCorrelation(value, ['type', 'request_id', 'outcome']) : value.outcome === 'rejected' && exactObjectWithCorrelation(value, ['type', 'request_id', 'outcome', 'error_code']);",
    "    default: return false;",
    "  }",
    "}",
  ];
}
