package recordingpresentation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"golang.org/x/sync/errgroup"
)

const (
	presentedFilesAssetKind     = "presented_files"
	presentedPageAssetKind      = "presented_page"
	presentedPageContentType    = "image/webp"
	maximumPresentedPageBytes   = 4 << 20
	maximumPresentedPagesAtOnce = 6
	// The recorder waits 30 seconds for the whole completion. Pages still on their way after this are left out.
	presentedPagesTime = 10 * time.Second
)

// PresentedFileFact is the page the Board showed from AtMS on, on the server wall clock.
type PresentedFileFact struct {
	AtMS int64
	// DocumentID is empty while no file was up.
	DocumentID  string
	Page        int32
	StartedAtMS int64
	// ImageKey is empty when the page's picture was never made.
	ImageKey string
	// View is nil while the whole page is on screen.
	View *PageView
}

// WholePageZoom fits the whole page in its area. Any other zoom sets the page's width as a percentage of that area's.
const WholePageZoom = 100

// PageView is the part of a zoomed page the presenter looked at.
type PageView struct {
	Zoom int32 `json:"zoom"`
	// Center is the middle of what they saw. It is nil while they are at the start of the page.
	Center *PagePoint `json:"center"`
}

// PagePoint is in 65,535ths of the page.
type PagePoint struct {
	X int32 `json:"x"`
	Y int32 `json:"y"`
}

func (fact PresentedFileFact) assetID() string {
	return presentedPageAssetID(fact.DocumentID, fact.Page)
}

func presentedPageAssetID(documentID string, page int32) string {
	return fmt.Sprintf("%s:%s:%d", presentedPageAssetKind, documentID, page)
}

type presentedPageReference struct {
	AssetID     string `json:"assetId"`
	StartedAtMS int64  `json:"startedAtMs"`
	// View is left out for a whole page.
	View *PageView `json:"view,omitempty"`
}

type presentedMoment struct {
	AtMS int64                   `json:"atMs"`
	Page *presentedPageReference `json:"page"`
}

// addPresentedFiles freezes the pages that were up with the presentation. They are optional: a page that cannot be
// stored in time leaves its moment without a page and never fails the media export.
func (freezer Freezer) addPresentedFiles(ctx context.Context, source CompletionSource, built *builtPresentation) error {
	facts := presentedFilesOnCaptureClock(source)
	wanted, missed := presentedPages(facts, MaximumAssets-len(built.Assets)-1)
	built.AssetsMissed = built.AssetsMissed || missed
	if len(wanted) == 0 {
		return nil
	}
	pages := freezer.storePresentedPages(ctx, source, wanted)
	if err := ctx.Err(); err != nil {
		return err
	}
	trace.SpanFromContext(ctx).SetAttributes(
		attribute.Int("chalk.capture.presented_pages", len(pages)),
		attribute.Int("chalk.capture.presented_pages_missing", len(wanted)-len(pages)),
	)
	if len(pages) == 0 {
		return nil
	}

	stored := make(map[string]struct{}, len(pages))
	for _, page := range pages {
		stored[page.Asset.ID] = struct{}{}
	}
	sidecar, err := momentsSidecar(source, presentedFilesAssetKind, presentedMoments(facts, stored))
	if err != nil {
		return err
	}
	for _, material := range append(pages, sidecar) {
		built.Assets = append(built.Assets, material)
		built.Timeline.Assets = append(built.Timeline.Assets, material.Asset)
	}
	if err := built.Timeline.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidCompletionSource, err)
	}
	return nil
}

// momentsSidecar is a frozen JSON file that lists what happened when, bound to its Recording.
func momentsSidecar[M any](source CompletionSource, kind string, moments []M) (assetMaterial, error) {
	body, err := json.Marshal(struct {
		Version           int    `json:"version"`
		RecordingID       string `json:"recordingId"`
		EpisodeID         string `json:"episodeId"`
		OriginAuthorityID string `json:"originAuthorityId"`
		CaptureEpoch      int64  `json:"captureEpoch"`
		Moments           []M    `json:"moments"`
	}{1, source.RecordingID.String(), source.EpisodeID.String(), source.PresentationHandle.String(), source.CaptureEpoch, moments})
	if err != nil {
		return assetMaterial{}, fmt.Errorf("encode recording %s: %w", kind, err)
	}
	digest := sha256.Sum256(body)
	digestHex := hex.EncodeToString(digest[:])
	return assetMaterial{Body: body, Asset: Asset{
		ID: kind, Kind: kind,
		ObjectKey:   presentationObjectPrefix(source) + "/assets/" + strings.ReplaceAll(kind, "_", "-") + "-" + digestHex + ".json",
		ContentType: "application/json", ByteSize: int64(len(body)), SHA256: digestHex,
	}}, nil
}

// presentedFilesOnCaptureClock keeps what the Recording could show. What was up before capture began is up at zero.
func presentedFilesOnCaptureClock(source CompletionSource) []PresentedFileFact {
	origin := source.CaptureReadyAt.UnixMilli()
	facts := make([]PresentedFileFact, 0, len(source.PresentedFiles))
	for _, fact := range source.PresentedFiles {
		fact.AtMS = max(0, fact.AtMS-origin)
		fact.StartedAtMS = min(fact.AtMS, fact.StartedAtMS-origin)
		if fact.AtMS >= source.DurationMillis {
			break
		}
		if last := len(facts) - 1; last >= 0 && facts[last].AtMS == fact.AtMS {
			facts[last] = fact
			continue
		}
		facts = append(facts, fact)
	}
	return facts
}

// presentedPages lists each page once, in the order the class saw them, and says whether some found no room.
func presentedPages(facts []PresentedFileFact, room int) (pages []PresentedFileFact, missed bool) {
	pages = make([]PresentedFileFact, 0)
	seen := make(map[string]struct{})
	for _, fact := range facts {
		if fact.DocumentID == "" || fact.ImageKey == "" {
			continue
		}
		if _, exists := seen[fact.assetID()]; exists {
			continue
		}
		if len(pages) >= room {
			return pages, true
		}
		seen[fact.assetID()] = struct{}{}
		pages = append(pages, fact)
	}
	return pages, false
}

func presentedMoments(facts []PresentedFileFact, stored map[string]struct{}) []presentedMoment {
	moments := make([]presentedMoment, 0, len(facts))
	for _, fact := range facts {
		moment := presentedMoment{AtMS: fact.AtMS}
		if _, exists := stored[fact.assetID()]; exists {
			moment.Page = &presentedPageReference{AssetID: fact.assetID(), StartedAtMS: fact.StartedAtMS, View: fact.View}
		}
		moments = append(moments, moment)
	}
	return moments
}

func (freezer Freezer) storePresentedPages(ctx context.Context, source CompletionSource, wanted []PresentedFileFact) []assetMaterial {
	ctx, cancel := context.WithTimeout(ctx, presentedPagesTime)
	defer cancel()
	results := make([]*assetMaterial, len(wanted))
	var group errgroup.Group
	group.SetLimit(maximumPresentedPagesAtOnce)
	for index, page := range wanted {
		group.Go(func() error {
			material, err := freezer.storePresentedPage(ctx, source, page)
			if err != nil {
				trace.SpanFromContext(ctx).AddEvent("presented_page_missing", trace.WithAttributes(attribute.String("error", err.Error())))
				return nil
			}
			results[index] = &material
			return nil
		})
	}
	_ = group.Wait()
	pages := make([]assetMaterial, 0, len(results)+1)
	for _, material := range results {
		if material != nil {
			pages = append(pages, *material)
		}
	}
	return pages
}

func (freezer Freezer) storePresentedPage(ctx context.Context, source CompletionSource, page PresentedFileFact) (assetMaterial, error) {
	if err := ctx.Err(); err != nil {
		return assetMaterial{}, err
	}
	object, err := freezer.objects.GetObject(ctx, page.ImageKey)
	if err != nil {
		return assetMaterial{}, err
	}
	if object.Body == nil {
		return assetMaterial{}, ErrObjectFactsMismatch
	}
	body, err := io.ReadAll(io.LimitReader(object.Body, maximumPresentedPageBytes+1))
	_ = object.Body.Close()
	if err != nil {
		return assetMaterial{}, err
	}
	if len(body) > maximumPresentedPageBytes || !strings.EqualFold(object.ContentType, presentedPageContentType) {
		return assetMaterial{}, ErrObjectFactsMismatch
	}
	digest := sha256.Sum256(body)
	digestHex := hex.EncodeToString(digest[:])
	asset := Asset{
		ID: page.assetID(), Kind: presentedPageAssetKind,
		ObjectKey:   existingAssetObjectKey(source, page.assetID(), presentedPageAssetKind, digestHex),
		ContentType: presentedPageContentType, ByteSize: int64(len(body)), SHA256: digestHex,
	}
	stored, err := freezer.putCanonical(ctx, source, asset.ObjectKey, asset.ContentType, body)
	if err != nil {
		return assetMaterial{}, err
	}
	return assetMaterial{Asset: asset, Stored: &stored}, nil
}
