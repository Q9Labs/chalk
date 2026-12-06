package episodechat

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// chatStore stands in for Postgres: it holds one Episode's messages in sequence order and at most one file.
type chatStore struct {
	endedAt  *time.Time
	messages []Message
	lookup   AttachmentLookup
	queries  []MessageQuery
}

func (s *chatStore) ListMessages(_ context.Context, query MessageQuery) (MessageRows, error) {
	s.queries = append(s.queries, query)
	start := 0
	if !query.After.IsZero() {
		start = -1
		for index, message := range s.messages {
			if message.MessageID == query.After {
				start = index + 1
			}
		}
		if start < 0 {
			return MessageRows{}, pagination.ErrInvalidCursor
		}
	}
	end := min(start+query.Limit, len(s.messages))
	return MessageRows{EpisodeEndedAt: s.endedAt, Messages: s.messages[start:end]}, nil
}

func (s *chatStore) GetAttachment(context.Context, AttachmentKey) (AttachmentLookup, error) {
	return s.lookup, nil
}

// objectStore is the storage provider boundary.
type objectStore struct {
	missing bool
	signed  []objectstorage.CreateDownloadURLInput
}

func (o *objectStore) InspectObject(context.Context, string) (objectstorage.ObjectFacts, error) {
	if o.missing {
		return objectstorage.ObjectFacts{}, objectstorage.ErrObjectNotFound
	}
	return objectstorage.ObjectFacts{}, nil
}

func (o *objectStore) CreateDownloadURL(_ context.Context, input objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	o.signed = append(o.signed, input)
	return objectstorage.SignedURL{Method: "GET", URL: "https://storage.test/" + input.Key}, nil
}

func newID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestListMessagesPagesThroughEveryMessageBySequence(t *testing.T) {
	endedAt := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	store := &chatStore{endedAt: &endedAt}
	for sequence := int64(1); sequence <= 5; sequence++ {
		store.messages = append(store.messages, Message{MessageID: newID(t), Sequence: sequence * 2, CreatedAt: endedAt.Add(time.Duration(sequence) * time.Minute)})
	}
	service := NewService(store, nil)
	input := ListInput{TenantID: newID(t), SpaceID: newID(t), EpisodeID: newID(t)}

	var sequences []int64
	var cursor *pagination.Cursor
	for pages := 1; ; pages++ {
		page, err := pagination.NewPageRequest(2, cursor)
		if err != nil {
			t.Fatal(err)
		}
		input.Page = page
		result, err := service.ListMessages(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		if result.FilesExpireAt == nil || !result.FilesExpireAt.Equal(endedAt.Add(FileRetention)) {
			t.Fatalf("files expire at %v, want %v", result.FilesExpireAt, endedAt.Add(FileRetention))
		}
		for _, message := range result.Messages {
			sequences = append(sequences, message.Sequence)
		}
		if !result.Page.HasMore {
			if result.Page.NextCursor != nil || pages != 3 {
				t.Fatalf("last page %d has cursor %v", pages, result.Page.NextCursor)
			}
			break
		}
		cursor = result.Page.NextCursor
		last := result.Messages[len(result.Messages)-1]
		if cursor.ID != last.MessageID || cursor.Order != cursorOrder {
			t.Fatalf("cursor %+v does not name the page's last message", cursor)
		}
	}
	if len(sequences) != 5 || sequences[0] != 2 || sequences[4] != 10 {
		t.Fatalf("sequences = %v", sequences)
	}
	for _, query := range store.queries {
		if query.Limit != 3 {
			t.Fatalf("read %d rows for a page of 2, want one more to see if another page follows", query.Limit)
		}
	}

	foreign, err := pagination.NewPageRequest(2, &pagination.Cursor{CreatedAt: endedAt, ID: store.messages[0].MessageID})
	if err != nil {
		t.Fatal(err)
	}
	input.Page = foreign
	if _, err := service.ListMessages(context.Background(), input); !errors.Is(err, pagination.ErrInvalidCursor) {
		t.Fatalf("a cursor of another list's order = %v, want ErrInvalidCursor", err)
	}

	store.endedAt = nil
	input.Page, _ = pagination.NewPageRequest(25, nil)
	if result, err := service.ListMessages(context.Background(), input); err != nil || result.FilesExpireAt != nil || result.Page.HasMore {
		t.Fatalf("a live Episode's chat = %+v, %v; want no expiry yet and one page", result.Page, err)
	}
}

func TestCreateAttachmentDownloadURLSignsOnlyAKeptFile(t *testing.T) {
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	recent, old := now.Add(-time.Hour), now.Add(-FileRetention)
	pdf := StoredAttachment{Attachment: Attachment{AttachmentID: newID(t), FileName: "notes.pdf", MIMEType: "application/pdf", ByteLength: 10}, ObjectKey: "chat/notes"}
	image := StoredAttachment{Attachment: Attachment{AttachmentID: newID(t), FileName: "board.png", MIMEType: "image/png", ByteLength: 10}, ObjectKey: "chat/board"}
	claimed := pdf
	claimed.CleanupClaimed = true
	for _, tc := range []struct {
		name        string
		lookup      AttachmentLookup
		missing     bool
		want        error
		disposition string
	}{
		{name: "live Episode", lookup: AttachmentLookup{Found: true, Attachment: pdf}, disposition: "attachment; filename=notes.pdf"},
		{name: "ended within retention", lookup: AttachmentLookup{EpisodeEndedAt: &recent, Found: true, Attachment: image}},
		{name: "ended past retention", lookup: AttachmentLookup{EpisodeEndedAt: &old, Found: true, Attachment: pdf}, want: ErrAttachmentExpired},
		{name: "deleted after retention", lookup: AttachmentLookup{EpisodeEndedAt: &old}, want: ErrAttachmentExpired},
		{name: "never shared", lookup: AttachmentLookup{EpisodeEndedAt: &recent}, want: ErrAttachmentNotFound},
		{name: "claimed by cleanup", lookup: AttachmentLookup{EpisodeEndedAt: &recent, Found: true, Attachment: claimed}, want: ErrAttachmentExpired},
		{name: "object gone", lookup: AttachmentLookup{EpisodeEndedAt: &recent, Found: true, Attachment: pdf}, missing: true, want: ErrAttachmentExpired},
	} {
		t.Run(tc.name, func(t *testing.T) {
			objects := &objectStore{missing: tc.missing}
			service := NewService(&chatStore{lookup: tc.lookup}, objects)
			service.now = func() time.Time { return now }
			input := DownloadInput{TenantID: newID(t), SpaceID: newID(t), EpisodeID: newID(t), AttachmentID: newID(t), ExpiresIn: time.Minute}
			signed, err := service.CreateAttachmentDownloadURL(context.Background(), input)
			if !errors.Is(err, tc.want) {
				t.Fatalf("error = %v, want %v", err, tc.want)
			}
			if tc.want != nil {
				if len(objects.signed) != 0 {
					t.Fatal("a refused file was signed")
				}
				return
			}
			if len(objects.signed) != 1 || signed.URL != "https://storage.test/"+tc.lookup.Attachment.ObjectKey {
				t.Fatalf("signed %v, URL %q", objects.signed, signed.URL)
			}
			if got := objects.signed[0]; got.ExpiresIn != time.Minute || got.ContentDisposition != tc.disposition {
				t.Fatalf("signed input = %+v, want lifetime 1m and disposition %q", got, tc.disposition)
			}
		})
	}

	service := NewService(&chatStore{lookup: AttachmentLookup{Found: true, Attachment: pdf}}, nil)
	input := DownloadInput{TenantID: newID(t), SpaceID: newID(t), EpisodeID: newID(t), AttachmentID: newID(t), ExpiresIn: time.Minute}
	if _, err := service.CreateAttachmentDownloadURL(context.Background(), input); !errors.Is(err, objectstorage.ErrStoreUnavailable) {
		t.Fatalf("without object storage = %v, want ErrStoreUnavailable", err)
	}
	input.ExpiresIn = 0
	if _, err := NewService(&chatStore{}, &objectStore{}).CreateAttachmentDownloadURL(context.Background(), input); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("a zero lifetime = %v, want ErrInvalidInput", err)
	}
}
