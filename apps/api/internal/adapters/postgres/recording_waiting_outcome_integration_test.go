package postgres_test

import (
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

// Losing a class because no recorder came is a loss of Chalk's own, and the Recording says so.
func TestAClassThatEndedWhileItWaitedSaysNoRecorderWasFree(t *testing.T) {
	// The stop is 16 minutes old, so a capture it left unfinished would page as recording-finish.
	const stop = `update recording_pipelines set stop_operation_id = gen_random_uuid(), stop_requested_at = now() - interval '16 minutes' where recording_id = $1`
	unfinished, err := os.ReadFile("../../../../../infrastructure/observability/production-alerts/recording-finish.sql")
	if err != nil {
		t.Fatal(err)
	}
	const end = `update episodes set status = 'ended', ended_at = now() where id = (select episode_id from recordings where id = $1)`
	const refuse = `update sync_publication_grant_reservations set status = 'failed', failure_code = 'provider_failed', control_revision = null
		where episode_id = (select episode_id from recordings where id = $1)`
	for _, scenario := range []struct {
		name       string
		mode       string
		published  bool
		statements []string
		want       string
	}{
		{name: "the class ended", mode: "automatic", published: true, statements: []string{end, stop}, want: "no_recorder_free"},
		{name: "the class ended and nobody told the recording", mode: "automatic", published: true, statements: []string{end}, want: "no_recorder_free"},
		{name: "the class outlived the longest recording", mode: "manual", published: true, statements: []string{`update recording_reservations set ends_at = now() - interval '1 second' where recording_id = $1`}, want: "no_recorder_free"},
		{name: "nobody had anything on", mode: "automatic", statements: []string{end, stop}, want: "nothing_to_record"},
		{name: "the only microphone was refused, so no recorder was asked for", mode: "automatic", published: true, statements: []string{refuse, end, stop}, want: "capture_stopped_before_completion"},
		{name: "a recorder had taken it", mode: "automatic", published: true, statements: []string{`update recording_jobs set attempt_count = 1 where recording_id = $1 and kind = 'capture'`, end, stop}, want: "capture_stopped_before_completion"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			tx, f := unclaimedCapture(t)
			setRecordingMode(t, tx, f.recordingID, scenario.mode)
			withdrawPublications(t, tx, f.recordingID)
			if scenario.published {
				publishInRecordingEpisode(t, tx, f.recordingID)
			}
			reserved := func() (count int) {
				t.Helper()
				if err := tx.QueryRow(t.Context(), `select reserved_episodes from recording_capacity where id = 1`).Scan(&count); err != nil {
					t.Fatal(err)
				}
				return count
			}
			paging := func() (count int) {
				t.Helper()
				if err := tx.QueryRow(t.Context(), string(unfinished)).Scan(&count); err != nil {
					t.Fatal(err)
				}
				return count
			}
			before, quiet := reserved(), paging()
			holdCapacity(t, tx)
			for _, statement := range append([]string{`update recordings set status = 'pending' where id = $1`}, scenario.statements...) {
				execCleanupFixture(t, tx, statement, f.recordingID.Bytes())
			}

			if stopped := slices.Contains(scenario.statements, stop); stopped != (paging() == quiet+1) {
				t.Fatalf("recording-finish counts %d before the clean-up, want the stopped capture on top of %d", paging(), quiet)
			}

			maintain(t, transactionalPipelineRepository(tx))
			if after := paging(); after != quiet {
				t.Fatalf("recording-finish still pages for %d captures after the class ended, want %d", after, quiet)
			}

			if code, message := publicRecordingFailure(t, tx, f.recordingID); code != scenario.want ||
				(code == "no_recorder_free") != (message == "The call ended before a recorder was free, so nothing was recorded.") {
				t.Fatalf("the API says %q %q, want %q", code, message, scenario.want)
			}
			if facts := readRecordingFacts(t, tx, f.recordingID); facts.status != "failed" || facts.failureCode == nil || *facts.failureCode != scenario.want {
				t.Fatalf("recording says %+v, want failed as %s", facts, scenario.want)
			}
			if after := reserved(); after != before {
				t.Fatalf("%d recordings are still counted, want %d", after, before)
			}
		})
	}
}

// A Tenant's daily recording minutes pay for what was recorded, so waiting for a recorder spends none of them.
func TestWaitingSpendsNoDailyRecordingMinutes(t *testing.T) {
	pool := stoppedCompletionPool(t)
	tenant := newWaitingTenant(t, pool)
	class := startClass(t, pool, tenant, 0)
	if err := class.askForRecording(t, waitingRepository(t, pool), 2*time.Hour); err != nil {
		t.Fatal(err)
	}
	day := time.Now().UTC().Truncate(24 * time.Hour)
	noon := day.Add(12 * time.Hour)
	runWaitingSQL(t, pool, `update recording_reservations set starts_at = $1::timestamptz - interval '45 minutes', ends_at = $1::timestamptz + interval '1 hour' where recording_id = $2`, noon, class.recording.Bytes())
	recorded := func(what string, want time.Duration) {
		t.Helper()
		usage, err := sqlc.New(pool).GetTenantRecordingUsage(t.Context(), sqlc.GetTenantRecordingUsageParams{
			TenantID:   pgtype.UUID{Bytes: tenant.Bytes(), Valid: true},
			ObservedAt: pgtype.Timestamptz{Time: noon, Valid: true},
			DayStart:   pgtype.Timestamptz{Time: day, Valid: true},
		})
		if err != nil || usage.ActiveCount != 1 || usage.RecordingSeconds != want.Seconds() {
			t.Fatalf("%s: %+v (%v), want one live recording and %s recorded", what, usage, err, want)
		}
	}
	recorded("45 minutes of waiting", 0)
	runWaitingSQL(t, pool, `update recording_pipelines set capture_ready_at = $1::timestamptz - interval '10 minutes' where recording_id = $2`, noon, class.recording.Bytes())
	recorded("a recorder took it 10 minutes ago", 10*time.Minute)
}
