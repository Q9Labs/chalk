package postgres

import (
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// chunkResultKey is API-owned and attempt-qualified. The source chunk key is
// never rewritten: retries only change the dispatcher result destination.
func chunkResultKey(tenantID, transcriptID utilities.ID, generation int64, chunkIndex, attempt int) string {
	return fmt.Sprintf("tenants/%s/transcripts/%s/chunks/%d/%d/attempt-%d.json", tenantID, transcriptID, generation, chunkIndex, attempt)
}

// finalArtifactKey is API-owned and fenced by the finalizer lease attempt.
func finalArtifactKey(tenantID, transcriptID utilities.ID, attempt int) string {
	return fmt.Sprintf("tenants/%s/transcripts/%s/attempts/%d/document.json", tenantID, transcriptID, attempt)
}

func transcriptionAttemptCleanupObjects(tenantID utilities.ID, rows []sqlc.ListTranscriptionCleanupAttemptsRow) map[string]string {
	objects := make(map[string]string, len(rows))
	for _, row := range rows {
		transcriptID := utilities.IDFromBytes(row.TranscriptID.Bytes)
		if row.ArtifactKey.Valid && row.ArtifactKey.String != "" {
			if row.ArtifactKind == "final_artifact" || row.ArtifactKind == "temp_result" {
				objects[row.ArtifactKey.String] = row.ArtifactKind
			}
			continue
		}
		for attempt := 1; attempt <= int(row.AttemptCount); attempt++ {
			switch row.ArtifactKind {
			case "transcription_finalize":
				objects[finalArtifactKey(tenantID, transcriptID, attempt)] = "final_artifact"
			case "transcription_chunk":
				if row.Generation.Valid && row.ChunkIndex.Valid {
					objects[chunkResultKey(tenantID, transcriptID, row.Generation.Int64, int(row.ChunkIndex.Int32), attempt)] = "temp_result"
				}
			}
		}
	}
	return objects
}
