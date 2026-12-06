package episodechat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/chatattachments"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
)

type Service struct {
	repository Repository
	objects    ObjectStore
	now        func() time.Time
	logger     *slog.Logger
}

// NewService reads chat from repository. objects may be nil when the deployment has no object storage: listing still
// works and a download URL fails with objectstorage.ErrStoreUnavailable.
func NewService(repository Repository, objects ObjectStore) Service {
	return Service{repository: repository, objects: objects, now: time.Now, logger: slog.Default()}
}

func (s Service) ListMessages(ctx context.Context, input ListInput) (MessagePage, error) {
	if input.TenantID.IsZero() || input.SpaceID.IsZero() || input.EpisodeID.IsZero() {
		return MessagePage{}, ErrInvalidInput
	}
	size := input.Page.Size()
	query := MessageQuery{TenantID: input.TenantID, SpaceID: input.SpaceID, EpisodeID: input.EpisodeID, Limit: size + 1}
	if cursor := input.Page.Cursor(); cursor != nil {
		if cursor.Order != cursorOrder {
			return MessagePage{}, pagination.ErrInvalidCursor
		}
		query.After = cursor.ID
	}
	rows, err := s.repository.ListMessages(ctx, query)
	if err != nil {
		return MessagePage{}, err
	}
	page := MessagePage{Messages: rows.Messages, FilesExpireAt: filesExpireAt(rows.EpisodeEndedAt), Page: pagination.Page{PageSize: size}}
	if len(page.Messages) > size {
		page.Messages = page.Messages[:size]
		last := page.Messages[size-1]
		page.Page.HasMore = true
		page.Page.NextCursor = &pagination.Cursor{CreatedAt: last.CreatedAt, ID: last.MessageID, Order: cursorOrder}
	}
	return page, nil
}

// CreateAttachmentDownloadURL signs a URL for a file shared in the Episode's chat. A file past its retention, or whose
// object is gone, returns ErrAttachmentExpired rather than a URL that would answer 404.
func (s Service) CreateAttachmentDownloadURL(ctx context.Context, input DownloadInput) (objectstorage.SignedURL, error) {
	if input.TenantID.IsZero() || input.SpaceID.IsZero() || input.EpisodeID.IsZero() || input.AttachmentID.IsZero() || input.ExpiresIn <= 0 {
		return objectstorage.SignedURL{}, ErrInvalidInput
	}
	if s.objects == nil {
		return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
	}
	key := AttachmentKey{TenantID: input.TenantID, SpaceID: input.SpaceID, EpisodeID: input.EpisodeID, AttachmentID: input.AttachmentID}
	lookup, err := s.repository.GetAttachment(ctx, key)
	if err != nil {
		return objectstorage.SignedURL{}, err
	}
	// After retention the cleanup worker deletes the file and then its row, so a missing row on such an Episode is
	// a file that expired, not one that never existed.
	if expiresAt := filesExpireAt(lookup.EpisodeEndedAt); expiresAt != nil && !s.now().Before(*expiresAt) {
		return objectstorage.SignedURL{}, ErrAttachmentExpired
	}
	if !lookup.Found {
		return objectstorage.SignedURL{}, ErrAttachmentNotFound
	}
	attachment := lookup.Attachment
	if attachment.CleanupClaimed {
		return objectstorage.SignedURL{}, ErrAttachmentExpired
	}
	if _, err := s.objects.InspectObject(ctx, attachment.ObjectKey); err != nil {
		if errors.Is(err, objectstorage.ErrObjectNotFound) {
			// The row says the file is kept, so a missing object is a storage fault worth a log line.
			s.logger.WarnContext(ctx, "episode chat attachment object missing",
				"event", "episode_chat.attachment_object_missing",
				"tenant_id", key.TenantID.String(), "episode_id", key.EpisodeID.String(), "attachment_id", key.AttachmentID.String())
			return objectstorage.SignedURL{}, ErrAttachmentExpired
		}
		return objectstorage.SignedURL{}, fmt.Errorf("inspect episode chat attachment: %w", err)
	}
	signed, err := s.objects.CreateDownloadURL(ctx, objectstorage.CreateDownloadURLInput{
		Key: attachment.ObjectKey, ExpiresIn: input.ExpiresIn,
		ContentDisposition: chatattachments.DownloadDisposition(attachment.MIMEType, attachment.FileName),
	})
	if err != nil {
		return objectstorage.SignedURL{}, fmt.Errorf("create episode chat attachment download url: %w", err)
	}
	return signed, nil
}

func filesExpireAt(endedAt *time.Time) *time.Time {
	if endedAt == nil {
		return nil
	}
	expiresAt := endedAt.Add(FileRetention)
	return &expiresAt
}
