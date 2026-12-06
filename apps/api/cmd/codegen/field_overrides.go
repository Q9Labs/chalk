package main

// fieldSchemaOverride returns the schema of a response field whose Go type cannot say it: a Tenant's own user
// reference, a closed set of values, or a list of branded ids. It builds a new map on every call because the caller
// extends the map it gets back.
func fieldSchemaOverride(schemaName string, fieldName string) (map[string]any, bool) {
	identity := schemaName == "EpisodeAttendance" || schemaName == "EpisodeChatMessageList"
	switch {
	case identity && fieldName == "external_id":
		return map[string]any{"type": "string"}, true
	case identity && fieldName == "identity_kind":
		return map[string]any{"type": "string", "enum": []string{"user", "agent", "guest"}}, true
	case schemaName == "EpisodeAttendance" && fieldName == "left_reason":
		return map[string]any{"anyOf": []map[string]any{
			{"type": "string", "enum": []string{"left", "episode_ended"}},
			{"type": "null"},
		}}, true
	case schemaName == "EpisodeChatMessageList" && fieldName == "participant_ids":
		return map[string]any{"type": "array", "items": schemaReference("ParticipantId")}, true
	}
	return nil, false
}
