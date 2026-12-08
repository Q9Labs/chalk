// transcript-redrive reopens a terminal_failure Transcript whose source audio is still retained, keeping its
// completed chunks and giving the dead-lettered and cancelled ones fresh attempts. It is read-only unless --apply.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/cloudflare/r2"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A redrive grants each unfinished chunk this many more attempts, within artifact_jobs' limit of 32. The counts
// are not reset, because result objects are keyed by attempt number.
const attemptGrant, maxAttempts = 4, 32

type objectInspector interface {
	InspectObject(context.Context, string) (objectstorage.ObjectFacts, error)
}

type chunkReport struct {
	Index     int32  `json:"index"`
	State     string `json:"state"`
	Attempts  int32  `json:"attempts"`
	ErrorCode string `json:"error_code,omitempty"`
	Audio     string `json:"audio"`
}

type report struct {
	TranscriptID   string        `json:"transcript_id"`
	DryRun         bool          `json:"dry_run"`
	Status         string        `json:"status"`
	SourceStatus   string        `json:"source_status"`
	ManifestAudio  string        `json:"manifest"`
	Chunks         []chunkReport `json:"chunks"`
	Outcome        string        `json:"outcome"`
	SourceDeadline string        `json:"source_deadline,omitempty"`
	RevivedJobs    int64         `json:"revived_jobs,omitempty"`
	WithdrawnJobs  int64         `json:"withdrawn_cleanup_jobs,omitempty"`
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "transcript-redrive:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, out io.Writer) error {
	flags := flag.NewFlagSet("transcript-redrive", flag.ContinueOnError)
	apply := flags.Bool("apply", false, "reopen the Transcript; default is a read-only dry run")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 1 {
		return errors.New("usage: transcript-redrive [--apply] <transcript-id>")
	}
	transcriptID, err := utilities.ParseID(flags.Arg(0))
	if err != nil {
		return errors.New("transcript id must be a UUID")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	pool, err := openDatabase(ctx, *apply)
	if err != nil {
		return err
	}
	defer pool.Close()
	store, err := r2.NewStore(config.R2Config{
		AccessKeyID: os.Getenv(config.R2AccessKeyID), SecretAccessKey: os.Getenv(config.R2SecretAccessKey),
		AccountID: os.Getenv(config.R2AccountID), Bucket: os.Getenv(config.R2Bucket),
		Endpoint: os.Getenv(config.R2Endpoint), RequestTimeout: 10 * time.Second,
	})
	if err != nil {
		return errors.New("invalid object storage configuration")
	}
	result, err := redrive(ctx, pool, store, transcriptID, *apply)
	if writeErr := json.NewEncoder(out).Encode(result); writeErr != nil {
		return errors.Join(err, writeErr)
	}
	return err
}

func openDatabase(ctx context.Context, apply bool) (*pgxpool.Pool, error) {
	url := os.Getenv(config.DatabaseURL)
	if url == "" {
		return nil, errors.New("CHALK_DATABASE_URL required")
	}
	poolConfig, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, errors.New("invalid database configuration")
	}
	if !apply {
		poolConfig.ConnConfig.RuntimeParams["default_transaction_read_only"] = "on"
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, errors.New("open database")
	}
	return pool, nil
}

// redrive checks the Transcript can be reopened and that every chunk it would revive still has its audio, then
// reopens it in one statement when apply is set. Any check that fails leaves the database untouched.
func redrive(ctx context.Context, db sqlc.DBTX, store objectInspector, transcriptID utilities.ID, apply bool) (report, error) {
	result := report{TranscriptID: transcriptID.String(), DryRun: !apply, Chunks: []chunkReport{}}
	queries := sqlc.New(db)
	id := pgtype.UUID{Bytes: transcriptID.Bytes(), Valid: true}
	transcript, err := queries.GetTranscriptForRedrive(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		result.Outcome = "not_found"
		return result, errors.New("transcript not found")
	}
	if err != nil {
		return result, fmt.Errorf("read transcript: %w", err)
	}
	result.Status, result.SourceStatus = transcript.Status, transcript.SourceStatus.String
	if outcome := ineligible(transcript); outcome != "" {
		result.Outcome = outcome
		return result, fmt.Errorf("transcript cannot be redriven: %s", outcome)
	}
	chunks, err := queries.ListTranscriptRedriveChunks(ctx, id)
	if err != nil {
		return result, fmt.Errorf("list chunks: %w", err)
	}
	result.ManifestAudio = audioState(ctx, store, transcript.SourceManifestKey.String, transcript.SourceManifestSize.Int64)
	missing, spent := result.ManifestAudio != "present", false
	for _, chunk := range chunks {
		spent = spent || chunk.AttemptCount+attemptGrant > maxAttempts
		audio := audioState(ctx, store, chunk.StorageKey, chunk.Size)
		missing = missing || audio != "present"
		result.Chunks = append(result.Chunks, chunkReport{Index: chunk.ChunkIndex, State: chunk.State, Attempts: chunk.AttemptCount, ErrorCode: chunk.ErrorCode.String, Audio: audio})
	}
	switch {
	case len(chunks) == 0:
		result.Outcome = "nothing_to_revive"
		return result, errors.New("transcript has no dead-lettered or cancelled chunks")
	case missing:
		result.Outcome = "missing_audio"
		return result, errors.New("the source manifest or some chunk audio is missing or unverifiable; nothing changed")
	case spent:
		result.Outcome = "attempts_exhausted"
		return result, fmt.Errorf("a chunk has no room for %d more attempts under the limit of %d", attemptGrant, maxAttempts)
	case !apply:
		result.Outcome = "would_redrive"
		return result, nil
	}
	row, err := queries.RedriveTranscript(ctx, id)
	if err != nil {
		return result, fmt.Errorf("redrive transcript: %w", err)
	}
	if !row.SourceDeadline.Valid || row.RevivedJobs != int64(len(chunks)) {
		result.Outcome = "changed_underneath"
		return result, errors.New("transcript or source changed during the redrive; rerun the dry run")
	}
	result.Outcome, result.RevivedJobs, result.WithdrawnJobs = "redriven", row.RevivedJobs, row.WithdrawnCleanupJobs
	result.SourceDeadline = row.SourceDeadline.Time.UTC().Format(time.RFC3339)
	return result, nil
}

func ineligible(transcript sqlc.GetTranscriptForRedriveRow) string {
	switch {
	case transcript.Status != "terminal_failure":
		return "not_terminal_failure"
	case !transcript.SourceStatus.Valid || transcript.SourceDeletedAt.Valid || transcript.SourceStatus.String == "deleted":
		return "source_deleted"
	case transcript.SourceStatus.String != "cleanup_pending":
		return "source_" + transcript.SourceStatus.String
	case transcript.SourceCleanupInFlight > 0:
		return "source_cleanup_in_flight"
	case !transcript.SourceExpiresAt.Time.After(time.Now()):
		return "source_expired"
	}
	return ""
}

func audioState(ctx context.Context, store objectInspector, key string, size int64) string {
	facts, err := store.InspectObject(ctx, key)
	switch {
	case errors.Is(err, objectstorage.ErrObjectNotFound):
		return "missing"
	case err != nil:
		return "unverifiable"
	case facts.Size != size:
		return "size_mismatch"
	}
	return "present"
}
