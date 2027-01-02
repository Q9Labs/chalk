package postgres_test

import (
	"context"
	"os"
	"slices"
	"strconv"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/providerbridge"
	"github.com/q9labs/chalk/apps/api/internal/provideroperations"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// publicationClass is an active Episode on a Chalk SFU node. The database, the publication service and the executor are
// real; the node and Sync's own writes are played by the test.
type publicationClass struct {
	t                            *testing.T
	pool                         *pgxpool.Pool
	service                      mediapublications.Service
	executor                     providerbridge.SFUExecutor
	node                         *classNode
	tenantID, spaceID, episodeID utilities.ID
	revision                     int64
}

type classPerson struct {
	id           utilities.ID
	connectionID string
	references   map[mediaplane.PublicationSource]mediapublications.PublishedReference
}

func newPublicationClass(t *testing.T) *publicationClass {
	t.Helper()
	if testing.Short() {
		t.Skip("postgres integration")
	}
	url := os.Getenv(config.DatabaseURL)
	if url == "" {
		url = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(t.Context()); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	class := adoptPublicationClass(t, pool, newCapturePlanWakeID(t), newCapturePlanWakeID(t), newCapturePlanWakeID(t))
	class.exec(`insert into tenants (id, name) values ($1, 'publication list')`, class.tenantID.Bytes())
	class.exec(`insert into spaces (id, name, tenant_id, slug, media_plane) values ($1, 'publication list', $2, $3, 'chalk_sfu')`,
		class.spaceID.Bytes(), class.tenantID.Bytes(), "publication-list-"+class.spaceID.String()[:8])
	class.exec(`insert into episodes (id, status, space_id, tenant_id, config_snapshot) values ($1, 'active', $2, $3, '{"roles":{"collaborator":["publishAudio","publishVideo","subscribe"]},"admission_policy":{"mode":"open"},"default_episode_duration_seconds":86400,"maximum_episode_duration_seconds":86400,"linger_window_seconds":0}'::jsonb)`,
		class.episodeID.Bytes(), class.spaceID.Bytes(), class.tenantID.Bytes())
	class.exec(`insert into sync_episode_control (tenant_id, space_id, episode_id, folded_state, state_schema_version, state_digest, snapshot_bytes)
		values ($1, $2, $3, '{}', 1, sha256('{}'::bytea), 2)`, class.tenantID.Bytes(), class.spaceID.Bytes(), class.episodeID.Bytes())
	return class
}

func adoptPublicationClass(t *testing.T, pool *pgxpool.Pool, tenantID, spaceID, episodeID utilities.ID) *publicationClass {
	t.Helper()
	node := &classNode{open: map[mediaplane.ClosedSourceTrack]classTrack{}}
	service := mediapublications.NewService(postgres.NewProviderOperationRepositoryWithPool(pool))
	executor := providerbridge.NewSFUExecutor(service, nil).WithChalkSFU(classBinding{postgres.NewEpisodeBindings(pool)}, func(string, int64) (providerbridge.ChalkNode, error) { return node, nil })
	return &publicationClass{t: t, pool: pool, service: service, executor: executor, node: node, tenantID: tenantID, spaceID: spaceID, episodeID: episodeID}
}

func (c *publicationClass) exec(statement string, arguments ...any) {
	c.t.Helper()
	if _, err := c.pool.Exec(c.t.Context(), statement, arguments...); err != nil {
		c.t.Fatal(err)
	}
}

func (c *publicationClass) nextRevision() int64 {
	c.revision++
	return c.revision
}

func (c *publicationClass) join() *classPerson {
	c.t.Helper()
	person := &classPerson{id: newCapturePlanWakeID(c.t), connectionID: newCapturePlanWakeID(c.t).String(), references: map[mediaplane.PublicationSource]mediapublications.PublishedReference{}}
	c.exec(`insert into participants (id, tenant_id, space_id, episode_id, capabilities, generation, status, role, media_connection_id, media_connection_generation)
		values ($1, $2, $3, $4, '{publishAudio,publishVideo}', 1, 'active', 'collaborator', $5, 1)`,
		person.id.Bytes(), c.tenantID.Bytes(), c.spaceID.Bytes(), c.episodeID.Bytes(), person.connectionID)
	return person
}

func (c *publicationClass) publish(person *classPerson, sources ...mediaplane.PublicationSource) {
	c.t.Helper()
	tracks := make([]mediapublications.PublishedTrack, 0, len(sources))
	for _, source := range sources {
		mid := strconv.Itoa(slices.Index(mediaplane.AllSources, source))
		tracks = append(tracks, mediapublications.PublishedTrack{Source: source, MID: mid, TrackName: string(source) + "-" + newCapturePlanWakeID(c.t).String()})
		c.node.open[mediaplane.ClosedSourceTrack{ConnectionID: person.connectionID, MID: mid}] = classTrack{owner: person.id.String(), source: source}
	}
	references, err := c.service.RecordPublishedTracks(c.t.Context(), mediapublications.RecordInput{
		TenantID: c.tenantID, EpisodeID: c.episodeID, ParticipantID: person.id, ParticipantGeneration: 1, ConnectionID: person.connectionID, Tracks: tracks,
	})
	if err != nil {
		c.t.Fatalf("publish: %v", err)
	}
	for _, reference := range references {
		person.references[reference.Source] = reference
	}
}

func (c *publicationClass) setAvailable(person *classPerson, source mediaplane.PublicationSource, enabled bool) {
	c.t.Helper()
	if err := c.service.RecordPublicationAvailability(c.t.Context(), mediapublications.AvailabilityInput{
		TenantID: c.tenantID, EpisodeID: c.episodeID, ParticipantID: person.id, Source: source, PublicationID: person.references[source].PublicationID, Enabled: enabled,
	}); err != nil {
		c.t.Fatal(err)
	}
}

func (c *publicationClass) closeInput(person *classPerson, source mediaplane.PublicationSource) mediapublications.CloseInput {
	reference := person.references[source]
	return mediapublications.CloseInput{TenantID: c.tenantID, EpisodeID: c.episodeID, ParticipantID: person.id, ParticipantGeneration: 1,
		ConnectionID: person.connectionID, MID: reference.MID, Source: source, PublicationID: reference.PublicationID}
}

// leave is what Sync commits for a leave or a lost connection: the person is left at once, and their removal waits in
// its queue (insert_leave_cleanup in external_operation_finalizer.ex).
func (c *publicationClass) leave(person *classPerson) {
	c.t.Helper()
	c.exec(`update participants set status = 'left', left_at = now() where id = $1`, person.id.Bytes())
	c.queueRemoval(person)
}

func (c *publicationClass) queueRemoval(person *classPerson) {
	c.t.Helper()
	c.exec(`insert into sync_external_operations (tenant_id, space_id, episode_id, external_operation_id, request_key, request_fingerprint,
			operation_name, target_participant_id, target_participant_generation, payload)
		values ($1, $2, $3, $5, $5::uuid::text, sha256('leave'::bytea), 'remove_participant', $4, 1, '{}')`,
		c.tenantID.Bytes(), c.spaceID.Bytes(), c.episodeID.Bytes(), person.id.Bytes(), newCapturePlanWakeID(c.t).Bytes())
}

// remove runs the queued removal through the executor, and settles it as Sync does once the provider confirms.
func (c *publicationClass) remove(person *classPerson, revision int64) {
	c.t.Helper()
	c.execute(provideroperations.OperationInput{Effect: provideroperations.EffectRemoveParticipant, ParticipantID: person.id, ParticipantGeneration: 1, ControlRevision: revision})
	c.settleRemoval(person)
}

func (c *publicationClass) settleRemoval(person *classPerson) {
	c.t.Helper()
	c.exec(`update sync_external_operations set status = 'applied', completed_at = now()
		where episode_id = $1 and target_participant_id = $2 and status = 'pending'`, c.episodeID.Bytes(), person.id.Bytes())
}

func (c *publicationClass) failRemoval(person *classPerson) {
	c.t.Helper()
	c.exec(`update sync_external_operations set status = 'failed', last_error_code = 'retry_exhausted', completed_at = now()
		where episode_id = $1 and target_participant_id = $2 and status = 'pending'`, c.episodeID.Bytes(), person.id.Bytes())
}

func (c *publicationClass) endEpisode() {
	c.t.Helper()
	c.exec(`update episodes set status = 'ending' where id = $1`, c.episodeID.Bytes())
	c.execute(provideroperations.OperationInput{Effect: provideroperations.EffectEndEpisode})
}

func (c *publicationClass) execute(input provideroperations.OperationInput) {
	c.t.Helper()
	input.OperationID, input.TenantID, input.EpisodeID = "publication-list-operation", c.tenantID, c.episodeID
	result := c.executor.Dispatch(c.t.Context(), input)
	if result.Outcome != provideroperations.OutcomeConfirmed && result.Outcome != provideroperations.OutcomeSatisfied {
		c.t.Fatalf("%s: %s %s", input.Effect, result.Outcome, result.Reason)
	}
}

func (c *publicationClass) latest() []provideroperations.Publication {
	c.t.Helper()
	observation, err := postgres.NewProviderOperationRepositoryWithPool(c.pool).LatestObservation(c.t.Context(), c.tenantID, c.episodeID)
	if err != nil {
		c.t.Fatal(err)
	}
	return observation.Publications
}

func (c *publicationClass) entries(person *classPerson) int {
	c.t.Helper()
	count := 0
	for _, publication := range c.latest() {
		if publication.ParticipantID == person.id {
			count++
		}
	}
	return count
}

func (c *publicationClass) live(person *classPerson) int {
	c.t.Helper()
	count := 0
	for _, publication := range c.latest() {
		if publication.ParticipantID == person.id && publication.Enabled {
			count++
		}
	}
	return count
}

func (c *publicationClass) storedBytes() (size int) {
	c.t.Helper()
	if err := c.pool.QueryRow(c.t.Context(), `select octet_length(publications::text) from provider_operation_observations
		where episode_id = $1 order by incarnation desc, sequence desc limit 1`, c.episodeID.Bytes()).Scan(&size); err != nil {
		c.t.Fatal(err)
	}
	return size
}

func (c *publicationClass) tracksOf(person *classPerson) []string {
	tracks := []string{}
	for _, reference := range person.references {
		tracks = append(tracks, person.connectionID+"/"+reference.MID)
	}
	slices.Sort(tracks)
	return tracks
}

func capturePlans(pool *pgxpool.Pool) postgres.RecordingCapturePlanRepository {
	return postgres.NewRecordingCapturePlanRepositoryWithQueriesAndTransactor(sqlc.New(pool), pool, nil)
}

// classBinding reads the seats from the database and names the one node of the test.
type classBinding struct{ postgres.EpisodeBindings }

func (classBinding) BindingOf(context.Context, utilities.ID, utilities.ID) (provider, node string, generation int64, err error) {
	return mediaplane.ProviderChalkSFU.SettingName(), "node", 1, nil
}

type classTrack struct {
	owner  string
	source mediaplane.PublicationSource
}

// classNode holds the tracks a Chalk SFU node has open. Like the node, a revoke names only the tracks it closed itself.
type classNode struct {
	open map[mediaplane.ClosedSourceTrack]classTrack
	// received holds the MIDs of what each connection receives.
	received map[string][]string
}

// drop ends the person's session the way a closed tab does, with nothing told to the API.
func (n *classNode) drop(person *classPerson) {
	for track, open := range n.open {
		if open.owner == person.id.String() {
			delete(n.open, track)
		}
	}
}

func (n *classNode) CloseTracks(_ context.Context, request mediaplane.CloseTracksRequest) (mediaplane.CloseTracksResponse, error) {
	if request.ReceiveOnly {
		return n.closeReceived(request)
	}
	already := true
	for _, track := range request.Tracks {
		key := mediaplane.ClosedSourceTrack{ConnectionID: request.ConnectionID, MID: track.Mid}
		if _, open := n.open[key]; open {
			already = false
			delete(n.open, key)
		}
	}
	return mediaplane.CloseTracksResponse{AlreadyClosed: already}, nil
}

func (n *classNode) EndEpisodeSessions(context.Context, mediaplane.EndEpisodeInput) ([]mediaplane.SessionOutcome, error) {
	clear(n.open)
	return nil, nil
}

func (n *classNode) CloseParticipant(context.Context, mediaplane.Scope) error { return nil }

func (n *classNode) ControlSources(_ context.Context, input mediaplane.ControlSourcesInput) ([]mediaplane.SourceControlResult, error) {
	results := make([]mediaplane.SourceControlResult, 0, len(input.Controls))
	for _, control := range input.Controls {
		result := mediaplane.SourceControlResult{SourceControl: control, Applied: true}
		for track, open := range n.open {
			if open.owner == control.ParticipantID && open.source == control.Source {
				result.Closed = append(result.Closed, track)
				delete(n.open, track)
			}
		}
		results = append(results, result)
	}
	return results, nil
}
