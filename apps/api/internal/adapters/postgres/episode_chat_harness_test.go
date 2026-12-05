package postgres

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/episodechat"
	"github.com/q9labs/chalk/apps/api/internal/httpapi"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// episodeChatHarness drives the real chat routes, service and repository against a migrated database. Only object
// storage is faked, because it is the provider boundary.
type episodeChatHarness struct {
	t       *testing.T
	pool    *pgxpool.Pool
	router  http.Handler
	key     *authentication.Principal
	objects *episodeChatObjects
}

type episodeChatObjects struct {
	missing map[string]bool
	signed  []objectstorage.CreateDownloadURLInput
}

func (o *episodeChatObjects) InspectObject(_ context.Context, key string) (objectstorage.ObjectFacts, error) {
	if o.missing[key] {
		return objectstorage.ObjectFacts{}, objectstorage.ErrObjectNotFound
	}
	return objectstorage.ObjectFacts{Object: objectstorage.Object{Key: key}}, nil
}

func (o *episodeChatObjects) CreateDownloadURL(_ context.Context, input objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	o.signed = append(o.signed, input)
	now := time.Now().UTC()
	return objectstorage.SignedURL{Method: http.MethodGet, URL: "https://storage.test/" + input.Key, SignedAt: now, ExpiresAt: now.Add(input.ExpiresIn), SignedHeader: map[string][]string{"host": {"storage.test"}}}, nil
}

// episodeChatFixture is one Tenant with two ended Episodes in a Space that share its chat stream, so their
// sequences interleave: the earlier Episode holds sequences 1 and 4, the later one 2, 3, 5, 6 and 7.
type episodeChatFixture struct {
	tenant, space, otherSpace           utilities.ID
	episode, earlier                    utilities.ID
	learner, guest, earlierParticipant  utilities.ID
	episodeEndedAt                      time.Time
	messages                            map[int64]utilities.ID
	pdf, image, pending, missing, early utilities.ID
	objectKeys                          map[utilities.ID]string
}

func newEpisodeChatHarness(t *testing.T) *episodeChatHarness {
	t.Helper()
	databaseURL := os.Getenv("CHALK_DATABASE_URL")
	if testing.Short() || databaseURL == "" {
		t.Skip("requires a migrated test database")
	}
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(t.Context()); err != nil {
		t.Skipf("test database unreachable: %v", err)
	}
	h := &episodeChatHarness{t: t, pool: pool, objects: &episodeChatObjects{missing: map[string]bool{}}}
	h.router = httpapi.NewRouter(httpapi.Options{
		TenantAuthz: authorization.NewTenantPolicy(nil, nil),
		EpisodeChat: episodechat.NewService(NewEpisodeChatRepository(pool), h.objects),
		Middleware: []func(http.Handler) http.Handler{func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if h.key != nil {
					r = r.WithContext(authentication.ContextWithPrincipal(r.Context(), *h.key))
				}
				next.ServeHTTP(w, r)
			})
		}},
	})
	return h
}

func (h *episodeChatHarness) exec(statement string, arguments ...any) {
	h.t.Helper()
	if _, err := h.pool.Exec(context.Background(), statement, arguments...); err != nil {
		h.t.Fatalf("%s: %v", strings.Fields(statement)[2], err)
	}
}

func (h *episodeChatHarness) seed() episodeChatFixture {
	h.t.Helper()
	f := episodeChatFixture{
		tenant: accountTenantIntegrationID(h.t), space: accountTenantIntegrationID(h.t), otherSpace: accountTenantIntegrationID(h.t),
		episode: accountTenantIntegrationID(h.t), earlier: accountTenantIntegrationID(h.t),
		learner: accountTenantIntegrationID(h.t), guest: accountTenantIntegrationID(h.t), earlierParticipant: accountTenantIntegrationID(h.t),
		episodeEndedAt: time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond),
		messages:       map[int64]utilities.ID{}, objectKeys: map[utilities.ID]string{},
		pdf: accountTenantIntegrationID(h.t), image: accountTenantIntegrationID(h.t), pending: accountTenantIntegrationID(h.t),
		missing: accountTenantIntegrationID(h.t), early: accountTenantIntegrationID(h.t),
	}
	identity := accountTenantIntegrationID(h.t)
	h.exec(`insert into tenants(id,name) values($1,'Episode chat proof')`, uuid(f.tenant))
	h.t.Cleanup(func() { h.cleanup(f.tenant) })
	for _, space := range []utilities.ID{f.space, f.otherSpace} {
		h.exec(`insert into spaces(id,tenant_id,name,slug,media_plane) values($1,$2,'Episode chat proof',$3,$4)`, uuid(space), uuid(f.tenant), "chat-"+space.String(), mediaplane.ProviderChalkSFU)
	}
	h.exec(`insert into episodes(id,tenant_id,space_id,status,config_snapshot,started_at,ended_at) values($1,$2,$3,'ended','{}',now()-interval '9 days',now()-interval '8 days')`, uuid(f.earlier), uuid(f.tenant), uuid(f.space))
	h.exec(`insert into episodes(id,tenant_id,space_id,status,config_snapshot,started_at,ended_at) values($1,$2,$3,'ended','{}',$4::timestamptz-interval '1 hour',$4)`, uuid(f.episode), uuid(f.tenant), uuid(f.space), f.episodeEndedAt)
	h.exec(`insert into identities(id,tenant_id,kind,external_id,display_name) values($1,$2,'user','learner-1','Learner')`, uuid(identity), uuid(f.tenant))
	participant := `insert into participants(id,tenant_id,space_id,episode_id,capabilities,generation,status,role,name,identity_id,joined_at) values($1,$2,$3,$4,'{sendChat}'::text[],1,'left','participant',$5,$6,now())`
	h.exec(participant, uuid(f.learner), uuid(f.tenant), uuid(f.space), uuid(f.episode), "Learner", uuid(identity))
	h.exec(participant, uuid(f.guest), uuid(f.tenant), uuid(f.space), uuid(f.episode), "Visitor", nullableUUID(utilities.ID{}))
	h.exec(participant, uuid(f.earlierParticipant), uuid(f.tenant), uuid(f.space), uuid(f.earlier), "Earlier", nullableUUID(utilities.ID{}))
	h.exec(`insert into sync_chat_streams(tenant_id,space_id) values($1,$2)`, uuid(f.tenant), uuid(f.space))
	senders := map[int64]struct {
		episode, participant utilities.ID
		name, text           string
	}{
		1: {f.earlier, f.earlierParticipant, "Earlier", "from the earlier Episode"},
		2: {f.episode, f.learner, "Learner (tablet)", "hello"},
		3: {f.episode, f.guest, "Visitor", "hi there"},
		4: {f.earlier, f.earlierParticipant, "Earlier", "also earlier"},
		5: {f.episode, f.learner, "Learner (tablet)", "two files"},
		6: {f.episode, f.guest, "Visitor", "react to me"},
		7: {f.episode, f.learner, "Learner (tablet)", ""},
	}
	start := f.episodeEndedAt.Add(-30 * time.Minute)
	for sequence := int64(1); sequence <= 7; sequence++ {
		sender := senders[sequence]
		f.messages[sequence] = accountTenantIntegrationID(h.t)
		h.exec(`insert into sync_chat_messages(tenant_id,space_id,episode_id,sequence,message_id,participant_id,participant_generation,client_message_id,request_fingerprint,display_name,message_text,encoded_bytes,created_at)
			values($1,$2,$3,$4,$5,$6,1,$7,repeat('c',32)::bytea,$8,$9,64,$10)`,
			uuid(f.tenant), uuid(f.space), uuid(sender.episode), sequence, uuid(f.messages[sequence]), uuid(sender.participant),
			fmt.Sprintf("client-message-%04d", sequence), sender.name, sender.text, start.Add(time.Duration(sequence)*time.Minute))
	}
	h.attach(f, f.episode, f.learner, f.pdf, "notes.pdf", "application/pdf", 5, 0)
	h.attach(f, f.episode, f.learner, f.image, "board.png", "image/png", 5, 1)
	h.attach(f, f.episode, f.learner, f.missing, "lost.pdf", "application/pdf", 7, 0)
	h.attach(f, f.earlier, f.earlierParticipant, f.early, "old.pdf", "application/pdf", 4, 0)
	// An upload that was never sent stays private to its sender.
	f.objectKeys[f.pending] = "chat-proof/" + f.pending.String()
	h.exec(`insert into sync_chat_attachments(tenant_id,space_id,episode_id,attachment_id,participant_id,participant_generation,client_attachment_id,request_fingerprint,upload_id,object_key,original_filename,mime_type,byte_length,sha256,status,expires_at)
		values($1,$2,$3,$4,$5,1,'client-attachment-pending',repeat('a',32)::bytea,gen_random_uuid(),$6,'draft.pdf','application/pdf',10,repeat('b',32)::bytea,'pending',now()+interval '1 day')`,
		uuid(f.tenant), uuid(f.space), uuid(f.episode), uuid(f.pending), uuid(f.learner), f.objectKeys[f.pending])
	for _, reaction := range []struct {
		participant utilities.ID
		emoji       string
	}{{f.learner, "👍"}, {f.guest, "👍"}, {f.learner, "🎉"}} {
		h.exec(`insert into sync_chat_message_reactions(tenant_id,space_id,message_id,participant_id,emoji) values($1,$2,$3,$4,$5)`, uuid(f.tenant), uuid(f.space), uuid(f.messages[6]), uuid(reaction.participant), reaction.emoji)
	}
	h.objects.missing[f.objectKeys[f.missing]] = true
	return f
}

func (h *episodeChatHarness) attach(f episodeChatFixture, episode, participant, attachment utilities.ID, name, mimeType string, sequence int64, ordinal int) {
	h.t.Helper()
	f.objectKeys[attachment] = "chat-proof/" + attachment.String()
	h.exec(`insert into sync_chat_attachments(tenant_id,space_id,episode_id,attachment_id,participant_id,participant_generation,client_attachment_id,request_fingerprint,upload_id,object_key,original_filename,mime_type,byte_length,sha256,immutable_object_identity,status,expires_at,finalized_at,message_sequence,message_ordinal,attached_at)
		values($1,$2,$3,$4,$5,1,$6,repeat('a',32)::bytea,gen_random_uuid(),$7,$8,$9,$10,repeat('b',32)::bytea,'object-version','attached',now()+interval '1 day',now(),$11,$12,now())`,
		uuid(f.tenant), uuid(f.space), uuid(episode), uuid(attachment), uuid(participant), "client-attachment-"+attachment.String()[:8],
		f.objectKeys[attachment], name, mimeType, int64(1000+ordinal), sequence, ordinal)
}

func (h *episodeChatHarness) cleanup(tenant utilities.ID) {
	for _, statement := range []string{
		`delete from sync_chat_message_reactions where tenant_id=$1`,
		`delete from sync_chat_attachments where tenant_id=$1`,
		`delete from sync_chat_messages where tenant_id=$1`,
		`delete from sync_chat_streams where tenant_id=$1`,
		`delete from participants where tenant_id=$1`,
		`delete from identities where tenant_id=$1`,
		`delete from episodes where tenant_id=$1`,
		`delete from spaces where tenant_id=$1`,
		`delete from tenants where id=$1`,
	} {
		_, _ = h.pool.Exec(context.Background(), statement, uuid(tenant))
	}
}

func (h *episodeChatHarness) keyFor(tenant utilities.ID, scopes ...authentication.Scope) {
	h.key = &authentication.Principal{Kind: authentication.PrincipalAPIKey, APIKeyID: accountTenantIntegrationID(h.t), TenantID: tenant, Scopes: scopes}
}

func episodeChatPath(tenant, space, episode utilities.ID) string {
	return "/v1/tenants/" + tenant.String() + "/spaces/" + space.String() + "/episodes/" + episode.String() + "/chat"
}

func (h *episodeChatHarness) call(method, path, body string) (int, map[string]any) {
	h.t.Helper()
	response := httptest.NewRecorder()
	h.router.ServeHTTP(response, httptest.NewRequest(method, path, strings.NewReader(body)))
	var decoded map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil {
		h.t.Fatalf("%s %s: body %q: %v", method, path, response.Body.String(), err)
	}
	return response.Code, decoded
}

func (h *episodeChatHarness) expect(method, path, body string, want int, code string) map[string]any {
	h.t.Helper()
	status, decoded := h.call(method, path, body)
	if status != want || (code != "" && errorCode(decoded) != code) {
		h.t.Fatalf("%s %s = %d %v, want %d %s", method, path, status, decoded, want, code)
	}
	return decoded
}

func (h *episodeChatHarness) download(tenant, space, episode, attachment utilities.ID, want int, code string) map[string]any {
	h.t.Helper()
	return h.expect(http.MethodPost, episodeChatPath(tenant, space, episode)+"/attachments/"+attachment.String()+"/download-url", `{"expires_in_seconds":60}`, want, code)
}
