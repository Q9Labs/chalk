package postgres

import (
	"encoding/json"
	"time"
)

type completionControlEventWire struct {
	Revision  int64           `json:"revision"`
	Name      string          `json:"event_name"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt time.Time       `json:"created_at"`
}

type completionCapturePlanWire struct {
	Revision        int64     `json:"revision"`
	CaptureEpoch    int64     `json:"capture_epoch"`
	SourceRevision  int64     `json:"source_revision"`
	PlanBytes       string    `json:"plan_bytes"`
	PlanFingerprint string    `json:"plan_fingerprint"`
	CreatedAt       time.Time `json:"created_at"`
}

type completionAttachmentWire struct {
	ID                      string `json:"attachment_id"`
	ObjectKey               string `json:"object_key"`
	ObjectETag              string `json:"object_etag"`
	ImmutableObjectIdentity string `json:"immutable_object_identity"`
	FileName                string `json:"original_filename"`
	MIMEType                string `json:"mime_type"`
	ByteLength              int64  `json:"byte_length"`
	SHA256                  string `json:"sha256"`
}

type completionChatMessageWire struct {
	ID                    string                     `json:"message_id"`
	Sequence              int64                      `json:"sequence"`
	ParticipantID         string                     `json:"participant_id"`
	ParticipantGeneration int64                      `json:"participant_generation"`
	DisplayName           string                     `json:"display_name"`
	Text                  string                     `json:"message_text"`
	CreatedAt             time.Time                  `json:"created_at"`
	Attachments           []completionAttachmentWire `json:"attachments"`
}

type completionWhiteboardSnapshotWire struct {
	SceneID    string            `json:"scene_id"`
	Revision   int64             `json:"revision"`
	Presenting bool              `json:"presenting"`
	AppState   json.RawMessage   `json:"app_state"`
	Elements   []json.RawMessage `json:"elements"`
}

type completionReactionWire struct {
	ID                    string    `json:"reaction_id"`
	ParticipantID         string    `json:"participant_id"`
	ParticipantGeneration int64     `json:"participant_generation"`
	DisplayName           string    `json:"display_name"`
	Value                 string    `json:"reaction"`
	OccurredAt            time.Time `json:"occurred_at"`
	ExpiresAt             time.Time `json:"expires_at"`
}
