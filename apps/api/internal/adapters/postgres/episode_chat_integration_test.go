package postgres

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/episodechat"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestEpisodeChatListsEveryMessageInOrderIntegration(t *testing.T) {
	h := newEpisodeChatHarness(t)
	f := h.seed()
	h.keyFor(f.tenant, authentication.ScopeEpisodesRead)

	var messages []map[string]any
	cursor, pages := "", 0
	for {
		path := episodeChatPath(f.tenant, f.space, f.episode) + "/messages?page_size=2"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		body := h.expect(http.MethodGet, path, "", http.StatusOK, "")
		pages++
		if body["episode_id"] != f.episode.String() {
			t.Fatalf("episode_id = %v", body["episode_id"])
		}
		page := body["messages"].([]any)
		for _, message := range page {
			messages = append(messages, message.(map[string]any))
		}
		paging := body["pagination"].(map[string]any)
		if paging["has_more"] != true {
			if paging["next_cursor"] != nil || len(page) != 1 {
				t.Fatalf("last page = %d messages, cursor %v", len(page), paging["next_cursor"])
			}
			break
		}
		if len(page) != 2 {
			t.Fatalf("page %d has %d messages, want 2", pages, len(page))
		}
		cursor = paging["next_cursor"].(string)
	}
	if pages != 3 {
		t.Fatalf("read %d pages, want 3", pages)
	}
	var sequences []float64
	for _, message := range messages {
		sequences = append(sequences, message["sequence"].(float64))
	}
	if !slices.Equal(sequences, []float64{2, 3, 5, 6, 7}) {
		t.Fatalf("sequences = %v, want only this Episode's messages in order", sequences)
	}
	for _, message := range messages {
		if message["message_id"] != f.messages[int64(message["sequence"].(float64))].String() {
			t.Fatalf("message %v has the wrong id", message["sequence"])
		}
	}

	learner := messages[0]["sender"].(map[string]any)
	if learner["participant_id"] != f.learner.String() || learner["display_name"] != "Learner (tablet)" || learner["identity_kind"] != "user" || learner["external_id"] != "learner-1" || messages[0]["text"] != "hello" {
		t.Fatalf("registered sender = %v, text %v", learner, messages[0]["text"])
	}
	guest := messages[1]["sender"].(map[string]any)
	if guest["participant_id"] != f.guest.String() || guest["identity_kind"] != "guest" || guest["external_id"] != nil {
		t.Fatalf("guest sender = %v", guest)
	}
	if text, ok := messages[4]["text"].(string); !ok || text != "" {
		t.Fatalf("a files-only message text = %v, want an empty string", messages[4]["text"])
	}

	expiresAt := f.episodeEndedAt.Add(episodechat.FileRetention).Format(time.RFC3339Nano)
	files := messages[2]["attachments"].([]any)
	if len(files) != 2 {
		t.Fatalf("attachments = %v, want the two files of sequence 5", files)
	}
	for index, want := range []struct {
		id         utilities.ID
		name, mime string
		byteLength float64
	}{{f.pdf, "notes.pdf", "application/pdf", 1000}, {f.image, "board.png", "image/png", 1001}} {
		file := files[index].(map[string]any)
		if file["attachment_id"] != want.id.String() || file["file_name"] != want.name || file["content_type"] != want.mime || file["byte_length"] != want.byteLength || file["expires_at"] != expiresAt {
			t.Fatalf("attachment %d = %v, want %v expiring %s", index, file, want, expiresAt)
		}
	}
	for _, index := range []int{0, 1, 3} {
		if attachments := messages[index]["attachments"].([]any); len(attachments) != 0 {
			t.Fatalf("message %d attachments = %v, want none (a pending upload is not shared)", index, attachments)
		}
	}

	reactions := map[string][]string{}
	for _, raw := range messages[3]["reactions"].([]any) {
		reaction := raw.(map[string]any)
		for _, id := range reaction["participant_ids"].([]any) {
			reactions[reaction["emoji"].(string)] = append(reactions[reaction["emoji"].(string)], id.(string))
		}
	}
	both := []string{f.learner.String(), f.guest.String()}
	slices.Sort(both)
	if len(reactions) != 2 || !slices.Equal(reactions["👍"], both) || !slices.Equal(reactions["🎉"], []string{f.learner.String()}) {
		t.Fatalf("reactions = %v", reactions)
	}
	if reactions := messages[0]["reactions"].([]any); len(reactions) != 0 {
		t.Fatalf("unreacted message reactions = %v", reactions)
	}
}

func TestEpisodeChatRefusesAnotherTenantSpaceOrEpisodeIntegration(t *testing.T) {
	h := newEpisodeChatHarness(t)
	f := h.seed()
	other := h.seed()
	messages := episodeChatPath(f.tenant, f.space, f.episode) + "/messages"

	h.keyFor(other.tenant, authentication.ScopeEpisodesRead)
	h.expect(http.MethodGet, messages, "", http.StatusForbidden, "access.forbidden")
	h.download(f.tenant, f.space, f.episode, f.pdf, http.StatusForbidden, "access.forbidden")

	h.keyFor(f.tenant, authentication.ScopeRecordingsRead)
	h.expect(http.MethodGet, messages, "", http.StatusForbidden, "access.forbidden")
	h.download(f.tenant, f.space, f.episode, f.pdf, http.StatusForbidden, "access.forbidden")

	h.keyFor(f.tenant, authentication.ScopeEpisodesRead)
	// Another Space of the Tenant, an Episode the Space never held, and another Tenant's Episode under this Tenant.
	for _, path := range []string{
		episodeChatPath(f.tenant, f.otherSpace, f.episode),
		episodeChatPath(f.tenant, f.space, accountTenantIntegrationID(t)),
		episodeChatPath(f.tenant, other.space, other.episode),
		episodeChatPath(f.tenant, f.space, other.episode),
	} {
		h.expect(http.MethodGet, path+"/messages", "", http.StatusNotFound, "episode.not_found")
		h.expect(http.MethodPost, path+"/attachments/"+f.pdf.String()+"/download-url", `{"expires_in_seconds":60}`, http.StatusNotFound, "episode.not_found")
	}

	// A cursor names a message; one from another Episode of the same Space is refused instead of restarting the list.
	foreign, err := pagination.EncodeCursor(pagination.Cursor{CreatedAt: time.Now(), ID: f.messages[4], Order: "sequence"})
	if err != nil {
		t.Fatal(err)
	}
	h.expect(http.MethodGet, messages+"?cursor="+foreign, "", http.StatusBadRequest, "pagination.invalid_cursor")
	episodeCursor, err := pagination.EncodeCursor(pagination.Cursor{CreatedAt: time.Now(), ID: f.messages[2]})
	if err != nil {
		t.Fatal(err)
	}
	h.expect(http.MethodGet, messages+"?cursor="+episodeCursor, "", http.StatusBadRequest, "pagination.invalid_cursor")

	h.download(f.tenant, f.space, f.episode, f.early, http.StatusNotFound, "chat.attachment_not_found")
	h.download(f.tenant, f.space, f.episode, f.pending, http.StatusNotFound, "chat.attachment_not_found")
	h.download(f.tenant, f.space, f.episode, other.pdf, http.StatusNotFound, "chat.attachment_not_found")
	if len(h.objects.signed) != 0 {
		t.Fatalf("a refused request signed %d URLs", len(h.objects.signed))
	}
}

func TestEpisodeChatAttachmentDownloadURLIntegration(t *testing.T) {
	h := newEpisodeChatHarness(t)
	f := h.seed()
	h.keyFor(f.tenant, authentication.ScopeEpisodesRead)

	body := h.download(f.tenant, f.space, f.episode, f.pdf, http.StatusOK, "")
	if body["method"] != http.MethodGet || body["url"] != "https://storage.test/"+f.objectKeys[f.pdf] || body["signed_at"] == nil || body["expires_at"] == nil || body["signed_headers"] == nil {
		t.Fatalf("download URL = %v", body)
	}
	h.download(f.tenant, f.space, f.episode, f.image, http.StatusOK, "")
	if len(h.objects.signed) != 2 {
		t.Fatalf("signed %d URLs, want 2", len(h.objects.signed))
	}
	pdf, image := h.objects.signed[0], h.objects.signed[1]
	if pdf.ExpiresIn != time.Minute || pdf.ContentDisposition != `attachment; filename=notes.pdf` || image.ContentDisposition != "" {
		t.Fatalf("signed inputs = %+v, %+v; want the participant download's disposition rule", pdf, image)
	}

	for _, seconds := range []string{"0", "301"} {
		h.expect(http.MethodPost, episodeChatPath(f.tenant, f.space, f.episode)+"/attachments/"+f.pdf.String()+"/download-url", `{"expires_in_seconds":`+seconds+`}`, http.StatusBadRequest, "url.invalid_expiration")
	}
	h.expect(http.MethodPost, episodeChatPath(f.tenant, f.space, f.episode)+"/attachments/not-an-id/download-url", `{"expires_in_seconds":60}`, http.StatusBadRequest, "chat.invalid_attachment")

	// The row says the file is kept but its object is gone: the caller gets a stable code, not a URL that answers 404.
	h.download(f.tenant, f.space, f.episode, f.missing, http.StatusGone, "chat.attachment_expired")
	// The earlier Episode ended past retention, so its files are gone whether or not cleanup has reached them yet.
	h.download(f.tenant, f.space, f.earlier, f.early, http.StatusGone, "chat.attachment_expired")
	h.download(f.tenant, f.space, f.earlier, accountTenantIntegrationID(t), http.StatusGone, "chat.attachment_expired")
	// Cleanup has claimed the file, so it may already be deleted.
	h.exec(`update sync_chat_attachments set cleanup_claim_token=gen_random_uuid(),cleanup_claimed_until=now()+interval '5 minutes' where tenant_id=$1 and attachment_id=$2`, uuid(f.tenant), uuid(f.image))
	h.download(f.tenant, f.space, f.episode, f.image, http.StatusGone, "chat.attachment_expired")
	if len(h.objects.signed) != 2 {
		t.Fatalf("an expired file was signed: %d URLs", len(h.objects.signed))
	}
}
