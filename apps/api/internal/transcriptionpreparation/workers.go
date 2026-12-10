// Package transcriptionpreparation runs transcription preparation inside the
// API. The API already unwraps every capture data key for the render fleet, so
// preparing speech here crosses no new trust boundary, and it keeps the plain
// key in this process instead of sending it to a droplet booted for the job.
package transcriptionpreparation

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingrender"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	// Lease is short because the API renews it every HeartbeatInterval: a
	// restarted API frees its jobs for another replica within two minutes.
	Lease             = 2 * time.Minute
	HeartbeatInterval = 10 * time.Second
	NoWorkWait        = 5 * time.Second
	restartWait       = 30 * time.Second
	objectTimeout     = 2 * time.Minute
)

// Pipeline is the job lease authority, the same one the recorder routes use.
type Pipeline interface {
	Claim(context.Context, recordingpipeline.ClaimInput) (recordingpipeline.Job, error)
	Heartbeat(context.Context, recordingpipeline.LeaseInput) (recordingpipeline.Job, error)
	Fail(context.Context, recordingpipeline.FailureInput) (recordingpipeline.Job, error)
}

// Authority is the render authority the recorder routes use, called in process.
type Authority interface {
	ResolveRenderInput(context.Context, recordingrender.Authority) (recordingrender.ResolvedInput, error)
	AccessRenderKey(context.Context, recordingrender.AccessKeyInput) (recordingrender.DataKey, error)
	ReserveRenderObject(context.Context, recordingrender.ReserveObjectInput) (recordingrender.ReservedObject, error)
	FinalizeRenderObject(context.Context, recordingrender.FinalizeObjectInput) (recordingrender.FinalizedObject, error)
	CommitRenderObject(context.Context, recordingrender.CommitObjectInput) (recordingrender.CommittedObject, error)
	CommitRender(context.Context, recordingrender.CommitInput) (recordingrender.CommitResult, error)
	CommitTranscriptionPreparation(context.Context, recordingrender.TranscriptionPreparationInput) (*recordingrender.TranscriptionResult, error)
}

type Config struct {
	Workers     int
	Environment string
	WorkRoot    string
	Logger      *slog.Logger
}

// Run keeps Workers transcription workers claiming until ctx ends. A worker
// whose daemon stops on an error is logged and restarted after a pause; its
// lease lapses and the job is retried like any other lost attempt.
func Run(ctx context.Context, pipeline Pipeline, authority Authority, config Config) error {
	if config.Workers <= 0 {
		return nil
	}
	if pipeline == nil || authority == nil || config.Logger == nil {
		return errors.New("transcription preparation needs a pipeline, an authority and a logger")
	}
	if config.WorkRoot == "" {
		config.WorkRoot = os.TempDir()
	}
	transfer := recorderworker.SignedObjectTransfer{Client: &http.Client{
		Timeout:       objectTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	factory, err := recorderworker.NewTranscriptionAttemptFactory(recorderworker.ProductionRenderAttemptConfig{
		Control: port{Authority: authority, SignedObjectTransfer: transfer}, WorkRoot: config.WorkRoot, Environment: config.Environment,
	})
	if err != nil {
		return fmt.Errorf("configure transcription preparation: %w", err)
	}
	var group sync.WaitGroup
	for range config.Workers {
		group.Go(func() { runWorker(ctx, pipeline, factory, config.Logger) })
	}
	group.Wait()
	return nil
}

func runWorker(ctx context.Context, pipeline Pipeline, factory recorderworker.RenderAttemptFactory, logger *slog.Logger) {
	for ctx.Err() == nil {
		owner, err := utilities.NewID()
		if err == nil {
			var daemon *recorderworker.RenderDaemon
			daemon, err = recorderworker.NewRenderDaemon(control{pipeline: pipeline, owner: owner.String(), logger: logger}, factory, recorderworker.RenderDaemonConfig{
				Lease: Lease, HeartbeatInterval: HeartbeatInterval, NoWorkWait: NoWorkWait,
			})
			if err == nil {
				err = daemon.Run(ctx)
			}
		}
		if ctx.Err() != nil {
			return
		}
		logger.ErrorContext(ctx, "transcription preparation worker stopped", "event", "recording.transcription_preparation_stopped", "error", err.Error())
		select {
		case <-ctx.Done():
		case <-time.After(restartWait):
		}
	}
}

// port is the attempt's render authority: the API's own service, plus signed
// object URLs for the bytes, exactly as a recorder worker sees them.
type port struct {
	Authority
	recorderworker.SignedObjectTransfer
}

// control leases transcription jobs straight from the pipeline service, under
// an owner no recorder node can hold.
type control struct {
	pipeline Pipeline
	owner    string
	logger   *slog.Logger
}

func (c control) ClaimJob(ctx context.Context, claimRequestID utilities.ID, leaseFor time.Duration) (recorderworker.ClaimResult, error) {
	token, err := utilities.NewID()
	if err != nil {
		return recorderworker.ClaimResult{}, err
	}
	job, err := c.pipeline.Claim(ctx, recordingpipeline.ClaimInput{
		ClaimRequestID: claimRequestID, Kind: recordingpipeline.JobKindTranscription,
		Owner: c.owner, LeaseToken: token.String(), LeaseFor: leaseFor,
	})
	if errors.Is(err, recordingpipeline.ErrJobNotFound) {
		return recorderworker.ClaimResult{}, recorderworker.NoWorkError{}
	}
	if err != nil {
		return recorderworker.ClaimResult{}, err
	}
	if job.Authority == nil {
		return recorderworker.ClaimResult{}, errors.New("transcription claim authority is unavailable")
	}
	claim := job.Authority
	return recorderworker.ClaimResult{
		ClaimRequestID: claimRequestID, Envelope: claim.Envelope, EnvelopeDigest: append([]byte(nil), claim.EnvelopeDigest...),
		LeaseToken: claim.LeaseToken, LeaseOwner: claim.LeaseOwner, LeaseExpiresAt: claim.LeaseExpiresAt,
		JourneyID: claim.JourneyID, TraceID: claim.TraceID,
	}, nil
}

func (c control) Heartbeat(ctx context.Context, lease recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	return c.pipeline.Heartbeat(ctx, lease)
}

func (c control) Fail(ctx context.Context, input recordingpipeline.FailureInput) (recordingpipeline.Job, error) {
	input.ErrorCode = recordingpipeline.SanitizeRenderFailureCode(input.ErrorCode)
	job, err := c.pipeline.Fail(ctx, input)
	if err == nil {
		observability.LogRenderAttemptFailure(ctx, c.logger, input)
	}
	return job, err
}
