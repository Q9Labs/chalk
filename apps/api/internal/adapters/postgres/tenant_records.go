package postgres

import (
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// tenantRecord holds the columns every tenant query returns.
type tenantRecord struct {
	ID                 pgtype.UUID
	Name               string
	CreatedByServiceID pgtype.Text
	ExternalID         pgtype.Text

	DefaultMediaPlane          pgtype.Text
	DefaultMediaPlaneApproved  bool
	MediaPlaneProviderConfig   []byte
	StorageProviderConfig      []byte
	CorsAllowedOrigins         []string
	LogoKey                    pgtype.Text
	RecordingRenderMode        string
	RecordingChat              string
	Website                    pgtype.Text
	UpdatedAt                  pgtype.Timestamptz
	CreatedAt                  pgtype.Timestamptz
	TranscriptionCeiling       string
	TranscriptionDefaultMode   string
	TranscriptLanguage         string
	ProviderPolicyVersion      string
	RecordingRetentionSeconds  int64
	TranscriptRetentionSeconds int64
	SourceWindowSeconds        int64
}

func createTenantRecord(row sqlc.CreateTenantRow) tenantRecord {
	return tenantRecord{
		ID:                 row.ID,
		Name:               row.Name,
		CreatedByServiceID: row.CreatedByServiceID,
		ExternalID:         row.ExternalID,

		DefaultMediaPlane:          row.DefaultMediaPlane,
		DefaultMediaPlaneApproved:  row.DefaultMediaPlaneApproved,
		MediaPlaneProviderConfig:   row.MediaPlaneProviderConfig,
		StorageProviderConfig:      row.StorageProviderConfig,
		CorsAllowedOrigins:         row.CorsAllowedOrigins,
		LogoKey:                    row.LogoKey,
		RecordingRenderMode:        row.RecordingRenderMode,
		RecordingChat:              row.RecordingChat,
		Website:                    row.Website,
		TranscriptionCeiling:       row.TranscriptionCeiling,
		TranscriptionDefaultMode:   row.TranscriptionDefaultMode,
		TranscriptLanguage:         row.TranscriptLanguage,
		ProviderPolicyVersion:      row.ProviderPolicyVersion,
		RecordingRetentionSeconds:  row.RecordingRetentionSeconds,
		TranscriptRetentionSeconds: row.TranscriptRetentionSeconds,
		SourceWindowSeconds:        row.SourceWindowSeconds,
		UpdatedAt:                  row.UpdatedAt,
		CreatedAt:                  row.CreatedAt,
	}
}

func getTenantRecord(row sqlc.GetTenantRow) tenantRecord {
	return tenantRecord{
		ID:                 row.ID,
		Name:               row.Name,
		CreatedByServiceID: row.CreatedByServiceID,
		ExternalID:         row.ExternalID,

		DefaultMediaPlane:          row.DefaultMediaPlane,
		DefaultMediaPlaneApproved:  row.DefaultMediaPlaneApproved,
		MediaPlaneProviderConfig:   row.MediaPlaneProviderConfig,
		StorageProviderConfig:      row.StorageProviderConfig,
		CorsAllowedOrigins:         row.CorsAllowedOrigins,
		LogoKey:                    row.LogoKey,
		RecordingRenderMode:        row.RecordingRenderMode,
		RecordingChat:              row.RecordingChat,
		Website:                    row.Website,
		TranscriptionCeiling:       row.TranscriptionCeiling,
		TranscriptionDefaultMode:   row.TranscriptionDefaultMode,
		TranscriptLanguage:         row.TranscriptLanguage,
		ProviderPolicyVersion:      row.ProviderPolicyVersion,
		RecordingRetentionSeconds:  row.RecordingRetentionSeconds,
		TranscriptRetentionSeconds: row.TranscriptRetentionSeconds,
		SourceWindowSeconds:        row.SourceWindowSeconds,
		UpdatedAt:                  row.UpdatedAt,
		CreatedAt:                  row.CreatedAt,
	}
}

func listTenantRecord(row sqlc.ListTenantsRow) tenantRecord {
	return tenantRecord{
		ID:                 row.ID,
		Name:               row.Name,
		CreatedByServiceID: row.CreatedByServiceID,
		ExternalID:         row.ExternalID,

		DefaultMediaPlane:          row.DefaultMediaPlane,
		DefaultMediaPlaneApproved:  row.DefaultMediaPlaneApproved,
		MediaPlaneProviderConfig:   row.MediaPlaneProviderConfig,
		StorageProviderConfig:      row.StorageProviderConfig,
		CorsAllowedOrigins:         row.CorsAllowedOrigins,
		LogoKey:                    row.LogoKey,
		RecordingRenderMode:        row.RecordingRenderMode,
		RecordingChat:              row.RecordingChat,
		Website:                    row.Website,
		TranscriptionCeiling:       row.TranscriptionCeiling,
		TranscriptionDefaultMode:   row.TranscriptionDefaultMode,
		TranscriptLanguage:         row.TranscriptLanguage,
		ProviderPolicyVersion:      row.ProviderPolicyVersion,
		RecordingRetentionSeconds:  row.RecordingRetentionSeconds,
		TranscriptRetentionSeconds: row.TranscriptRetentionSeconds,
		SourceWindowSeconds:        row.SourceWindowSeconds,
		UpdatedAt:                  row.UpdatedAt,
		CreatedAt:                  row.CreatedAt,
	}
}

func updateTenantRecord(row sqlc.UpdateTenantRow) tenantRecord {
	return tenantRecord{
		ID:                 row.ID,
		Name:               row.Name,
		CreatedByServiceID: row.CreatedByServiceID,
		ExternalID:         row.ExternalID,

		DefaultMediaPlane:          row.DefaultMediaPlane,
		DefaultMediaPlaneApproved:  row.DefaultMediaPlaneApproved,
		MediaPlaneProviderConfig:   row.MediaPlaneProviderConfig,
		StorageProviderConfig:      row.StorageProviderConfig,
		CorsAllowedOrigins:         row.CorsAllowedOrigins,
		LogoKey:                    row.LogoKey,
		RecordingRenderMode:        row.RecordingRenderMode,
		RecordingChat:              row.RecordingChat,
		Website:                    row.Website,
		TranscriptionCeiling:       row.TranscriptionCeiling,
		TranscriptionDefaultMode:   row.TranscriptionDefaultMode,
		TranscriptLanguage:         row.TranscriptLanguage,
		ProviderPolicyVersion:      row.ProviderPolicyVersion,
		RecordingRetentionSeconds:  row.RecordingRetentionSeconds,
		TranscriptRetentionSeconds: row.TranscriptRetentionSeconds,
		SourceWindowSeconds:        row.SourceWindowSeconds,
		UpdatedAt:                  row.UpdatedAt,
		CreatedAt:                  row.CreatedAt,
	}
}
