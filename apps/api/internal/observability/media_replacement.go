package observability

import (
	"context"
	"slices"
)

// MediaReplacementCauses is shared by the wire contract and the log boundary.
// Unknown values are ignored so diagnostics cannot interrupt media negotiation.
func MediaReplacementCauses() []string {
	return []string{
		"user_pause", "moderation_pause", "sync_recovery_loss", "discovery_absent",
		"capture_cleanup", "consent_revoked", "publish_failure", "enable_failure", "projection_mismatch",
		"forced_pause", "local_signaling_failure", "remote_signaling_failure", "dormant_connection", "access_refresh", "receive_stalled", "section_budget",
		"hidden_page_resume",
	}
}

// LogMediaConnectionReplacement names the Episode, Participant and new connection, so a reader that joins rows by those ids, as
// diagnose does, can tell whose connection was replaced and why.
func LogMediaConnectionReplacement(ctx context.Context, cause, tenantID, episodeID, participantID, connectionID string) {
	if !slices.Contains(MediaReplacementCauses(), cause) {
		return
	}
	RequestLogger(ctx).InfoContext(ctx, "media connection replacement",
		"event", "media.connection_replacement",
		"replacement_cause", cause,
		"tenant_id", tenantID,
		"episode_id", episodeID,
		"participant_id", participantID,
		"connection_id", connectionID,
	)
}
