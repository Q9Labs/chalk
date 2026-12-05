// Package episodechat reads an Episode's chat for the Tenant's own server: every message in order, and a short-lived
// download URL for each file shared in it. Sync writes the chat; this package only reads it, so an integration can copy
// the chat before retention deletes it.
package episodechat

import (
	"context"
	"errors"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectcleanup"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// FileRetention is how long after its Episode ends a shared file stays downloadable. The chat attachment cleanup
// worker deletes the file after that, and Sync deletes the Episode's messages on the same schedule.
const FileRetention = objectcleanup.Retention

// cursorOrder names the message order a cursor belongs to, so a cursor from another list is refused.
const cursorOrder = "sequence"

var (
	ErrInvalidInput    = errors.New("invalid episode chat input")
	ErrEpisodeNotFound = errors.New("episode not found")
	// ErrAttachmentNotFound means no message of the Episode carries the file.
	ErrAttachmentNotFound = errors.New("chat attachment not found")
	// ErrAttachmentExpired means the file was shared but can no longer be downloaded: its retention ran out or its
	// stored object is gone.
	ErrAttachmentExpired = errors.New("chat attachment expired")
)

// Sender is the Participant seat that sent a message. DisplayName is the name the message was sent under.
type Sender struct {
	ParticipantID utilities.ID
	DisplayName   string
	// IdentityKind is user, agent or guest, decided as attendance decides it.
	IdentityKind string
	// ExternalID is the integration's own reference for a registered identity, nil for a guest.
	ExternalID *string
}

type Attachment struct {
	AttachmentID utilities.ID
	FileName     string
	MIMEType     string
	ByteLength   int64
}

// Reaction is one emoji on a message and the Participants who added it.
type Reaction struct {
	Emoji          string
	ParticipantIDs []utilities.ID
}

type Message struct {
	MessageID   utilities.ID
	Sequence    int64
	CreatedAt   time.Time
	Sender      Sender
	Text        string
	Attachments []Attachment
	Reactions   []Reaction
}

type ListInput struct {
	TenantID  utilities.ID
	SpaceID   utilities.ID
	EpisodeID utilities.ID
	Page      pagination.PageRequest
}

type MessagePage struct {
	Messages []Message
	// FilesExpireAt is when the Episode's shared files stop being downloadable, nil while the Episode is live.
	FilesExpireAt *time.Time
	Page          pagination.Page
}

type DownloadInput struct {
	TenantID     utilities.ID
	SpaceID      utilities.ID
	EpisodeID    utilities.ID
	AttachmentID utilities.ID
	ExpiresIn    time.Duration
}

// MessageQuery reads up to Limit messages of one Episode after the message After, oldest first.
type MessageQuery struct {
	TenantID  utilities.ID
	SpaceID   utilities.ID
	EpisodeID utilities.ID
	// After is the message the previous page ended with, zero for the first page.
	After utilities.ID
	Limit int
}

type MessageRows struct {
	EpisodeEndedAt *time.Time
	Messages       []Message
}

type AttachmentKey struct {
	TenantID     utilities.ID
	SpaceID      utilities.ID
	EpisodeID    utilities.ID
	AttachmentID utilities.ID
}

type StoredAttachment struct {
	Attachment
	ObjectKey string
	// CleanupClaimed is true once the cleanup worker has started deleting the file.
	CleanupClaimed bool
}

// AttachmentLookup is the Episode's end and, when a message of the Episode carries it, the file.
type AttachmentLookup struct {
	EpisodeEndedAt *time.Time
	Found          bool
	Attachment     StoredAttachment
}

type Repository interface {
	// ListMessages returns ErrEpisodeNotFound unless the Episode is the Tenant's in that Space, and
	// pagination.ErrInvalidCursor when After is not a message of the Episode.
	ListMessages(context.Context, MessageQuery) (MessageRows, error)
	// GetAttachment returns ErrEpisodeNotFound unless the Episode is the Tenant's in that Space.
	GetAttachment(context.Context, AttachmentKey) (AttachmentLookup, error)
}

type ObjectStore interface {
	InspectObject(context.Context, string) (objectstorage.ObjectFacts, error)
	CreateDownloadURL(context.Context, objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error)
}
