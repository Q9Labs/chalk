package recordingpresentation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
)

type presentationObjectStore interface {
	PutObject(context.Context, objectstorage.PutObjectInput) (objectstorage.Object, error)
	GetObject(context.Context, string) (objectstorage.ObjectReader, error)
}

type Freezer struct {
	sources CompletionSourceStore
	objects presentationObjectStore
	now     func() time.Time
}

func NewFreezer(sources CompletionSourceStore, objects presentationObjectStore) (Freezer, error) {
	if sources == nil || objects == nil {
		return Freezer{}, ErrInvalidCompletionSource
	}
	return Freezer{sources: sources, objects: objects, now: time.Now}, nil
}

func (freezer Freezer) Prepare(ctx context.Context, authority CompletionAuthority) (prepared PreparedPresentation, completionErr error) {
	ctx, span := otel.Tracer("chalk/recordingpresentation").Start(ctx, "recording.capture.complete.presentation")
	stage := "source_load"
	span.SetAttributes(attribute.String("chalk.capture.job_id", authority.JobID.String()),
		attribute.String("chalk.capture.worker_id", authority.LeaseOwner))
	defer func() {
		span.SetAttributes(attribute.String("chalk.capture.completion.stage", stage))
		if completionErr != nil {
			span.SetAttributes(attribute.String("chalk.capture.completion.outcome", "error"))
			span.SetStatus(codes.Error, stage+" failed")
		} else {
			span.SetAttributes(attribute.String("chalk.capture.completion.outcome", "ok"))
		}
		span.End()
	}()
	if err := authority.Validate(); err != nil {
		return PreparedPresentation{}, err
	}
	if freezer.sources == nil || freezer.objects == nil || freezer.now == nil {
		return PreparedPresentation{}, ErrInvalidCompletionSource
	}
	source, err := freezer.sources.LoadCompletionSource(ctx, authority)
	if err != nil {
		return PreparedPresentation{}, err
	}
	if source.CaptureEpoch != authority.CaptureEpoch {
		return PreparedPresentation{}, ErrInvalidCompletionSource
	}
	span.SetAttributes(attribute.String("chalk.capture.recording_id", source.RecordingID.String()))
	span.AddEvent("source_loaded")
	stage = "presentation_build"
	built, err := buildPresentation(source)
	if err != nil {
		return PreparedPresentation{}, err
	}
	span.AddEvent("presentation_built")
	stage = "object_inventory"

	stage = "object_io"
	assets, timelineObject, manifestObject, timelineDigest, err := freezer.prepareObjects(ctx, source, built)
	if err != nil {
		return PreparedPresentation{}, err
	}

	span.AddEvent("objects_stored")
	return PreparedPresentation{
		PresentationHandle: source.PresentationHandle,
		TenantID:           source.TenantID, SpaceID: source.SpaceID, EpisodeID: source.EpisodeID,
		RecordingID: source.RecordingID, CaptureEpoch: source.CaptureEpoch,
		SchemaVersion: SchemaVersion, ProfileVersion: source.Profile.Version,
		DurationMillis:     source.DurationMillis,
		PresentationSHA256: append([]byte(nil), timelineDigest[:]...),
		PresentationObject: timelineObject, AssetManifestObject: manifestObject,
		Assets: assets, FrozenAt: freezer.now().UTC(),
	}, nil
}

func (freezer Freezer) prepareObjects(ctx context.Context, source CompletionSource, built builtPresentation) ([]PreparedAsset, ObjectFact, ObjectFact, [32]byte, error) {
	timelineBytes, err := built.Timeline.CanonicalBytes()
	if err != nil {
		return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, err
	}
	timelineDigest := sha256.Sum256(timelineBytes)
	timelineKey := presentationObjectPrefix(source) + "/timeline-" + hex.EncodeToString(timelineDigest[:]) + ".json"
	plannedKeys := make([]string, 0, len(built.Assets)+1)
	for _, material := range built.Assets {
		plannedKeys = append(plannedKeys, material.Asset.ObjectKey)
	}
	plannedKeys = append(plannedKeys, timelineKey)
	if err := freezer.sources.RecordPresentationObjectKeys(ctx, source, plannedKeys); err != nil {
		return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, fmt.Errorf("record recording presentation object keys: %w", err)
	}
	assets := make([]PreparedAsset, 0, len(built.Assets))
	for ordinal, material := range built.Assets {
		var facts ObjectFact
		if material.Existing != nil {
			facts, err = freezer.copyExistingCanonical(ctx, source, material.Asset.ObjectKey, *material.Existing)
		} else {
			facts, err = freezer.putCanonical(ctx, source, material.Asset.ObjectKey, material.Asset.ContentType, material.Body)
		}
		if err != nil {
			return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, fmt.Errorf("prepare recording presentation asset %q: %w", material.Asset.ID, err)
		}
		if !timelineAssetMatchesObject(material.Asset, facts) {
			return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, ErrObjectFactsMismatch
		}
		assets = append(assets, PreparedAsset{Ordinal: ordinal, Asset: material.Asset, Object: facts})
	}

	timelineObject, err := freezer.putCanonical(ctx, source, timelineKey, "application/json", timelineBytes)
	if err != nil {
		return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, fmt.Errorf("store recording presentation timeline: %w", err)
	}

	manifest := AssetManifest{
		SchemaVersion: AssetManifestSchemaVersion, PresentationHandle: source.PresentationHandle.String(),
		Assets: make([]AssetManifestEntry, 0, len(assets)),
	}
	for _, asset := range assets {
		manifest.Assets = append(manifest.Assets, AssetManifestEntry{
			Ordinal: asset.Ordinal, ID: asset.Asset.ID, Kind: asset.Asset.Kind,
			ObjectKey: asset.Object.Key, ObjectVersion: asset.Object.Version,
			ObjectETag: asset.Object.ETag, ContentType: asset.Object.ContentType,
			ByteSize: asset.Object.ByteSize, SHA256: hex.EncodeToString(asset.Object.SHA256),
		})
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, fmt.Errorf("encode recording presentation asset manifest: %w", err)
	}
	manifestDigest := sha256.Sum256(manifestBytes)
	manifestKey := presentationObjectPrefix(source) + "/assets-" + hex.EncodeToString(manifestDigest[:]) + ".json"
	if err := freezer.sources.RecordPresentationObjectKeys(ctx, source, []string{manifestKey}); err != nil {
		return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, fmt.Errorf("record recording presentation manifest object key: %w", err)
	}
	manifestObject, err := freezer.putCanonical(ctx, source, manifestKey, "application/json", manifestBytes)
	if err != nil {
		return nil, ObjectFact{}, ObjectFact{}, [32]byte{}, fmt.Errorf("store recording presentation asset manifest: %w", err)
	}

	return assets, timelineObject, manifestObject, timelineDigest, nil
}
