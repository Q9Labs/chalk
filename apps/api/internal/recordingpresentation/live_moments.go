package recordingpresentation

import (
	"context"
	"encoding/json"
	"fmt"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

const liveMomentsAssetKind = "live_moments"

// LiveMomentFact is one saved moment of writing on a page, pointing or an AI card, on the server wall clock.
type LiveMomentFact struct {
	AtMS   int64
	Kind   string
	Moment json.RawMessage
}

// liveMomentWire is a moment as Sync and the database save it.
type liveMomentWire struct {
	DocumentID    string           `json:"document_id"`
	Page          int32            `json:"page"`
	PresenterID   string           `json:"presenter_id"`
	Paused        bool             `json:"paused"`
	Marks         []annotationMark `json:"marks"`
	Change        json.RawMessage  `json:"change"`
	CardID        string           `json:"card_id"`
	SenderID      string           `json:"sender_id"`
	Card          json.RawMessage  `json:"card"`
	Surface       string           `json:"surface"`
	SharerID      string           `json:"sharer_id"`
	ParticipantID string           `json:"participant_id"`
	Name          string           `json:"name"`
	Color         string           `json:"color"`
	Samples       [][3]float64     `json:"samples"`
}

type liveMomentHeader struct {
	AtMS int64  `json:"atMs"`
	Kind string `json:"kind"`
}

type pageMarksMoment struct {
	liveMomentHeader
	PageAssetID string           `json:"pageAssetId"`
	PresenterID string           `json:"presenterId"`
	Paused      bool             `json:"paused"`
	Marks       []annotationMark `json:"marks"`
}

type pageChangeMoment struct {
	liveMomentHeader
	PageAssetID string          `json:"pageAssetId"`
	PresenterID string          `json:"presenterId"`
	Change      json.RawMessage `json:"change"`
}

type cardMoment struct {
	liveMomentHeader
	CardID   string          `json:"cardId"`
	SenderID string          `json:"senderId"`
	Card     json.RawMessage `json:"card"`
}

type pointerMoment struct {
	liveMomentHeader
	Surface       string       `json:"surface"`
	PageAssetID   string       `json:"pageAssetId,omitempty"`
	SharerID      string       `json:"sharerId,omitempty"`
	ParticipantID string       `json:"participantId"`
	Name          string       `json:"name"`
	Color         string       `json:"color"`
	Samples       [][3]float64 `json:"samples"`
}

// addLiveMoments freezes what people wrote on pages, where they pointed and the AI's cards with the presentation. A
// moment that cannot be read is left out: it never costs the class its video.
func (freezer Freezer) addLiveMoments(ctx context.Context, source CompletionSource, built *builtPresentation) error {
	moments, visible, unread := liveMomentsOnCaptureClock(source)
	trace.SpanFromContext(ctx).SetAttributes(
		attribute.Int("chalk.capture.live_moments", len(moments)),
		attribute.Int("chalk.capture.live_moments_unread", unread),
	)
	if !visible {
		return nil
	}
	if len(built.Assets) >= MaximumAssets {
		built.AssetsMissed = true
		return nil
	}
	sidecar, err := momentsSidecar(source, liveMomentsAssetKind, moments)
	if err != nil {
		return err
	}
	built.Assets = append(built.Assets, sidecar)
	built.Timeline.Assets = append(built.Timeline.Assets, sidecar.Asset)
	if err := built.Timeline.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidCompletionSource, err)
	}
	return nil
}

// liveMomentsOnCaptureClock keeps what the Recording could show, and reports whether any of it can be seen. What was
// there before capture began is there at zero.
func liveMomentsOnCaptureClock(source CompletionSource) (moments []any, visible bool, unread int) {
	origin := source.CaptureReadyAt.UnixMilli()
	moments = make([]any, 0, len(source.LiveMoments))
	for _, fact := range source.LiveMoments {
		header := liveMomentHeader{AtMS: max(0, fact.AtMS-origin), Kind: fact.Kind}
		if header.AtMS >= source.DurationMillis {
			break
		}
		moment, seen, err := fact.onCaptureClock(header, origin, source.DurationMillis)
		if err != nil {
			unread++
			continue
		}
		if moment != nil {
			moments = append(moments, moment)
			visible = visible || seen
		}
	}
	return moments, visible, unread
}

func (fact LiveMomentFact) onCaptureClock(header liveMomentHeader, origin, duration int64) (moment any, seen bool, err error) {
	var saved liveMomentWire
	if err := json.Unmarshal(fact.Moment, &saved); err != nil {
		return nil, false, fmt.Errorf("read recorded moment: %w", err)
	}
	pageAssetID := ""
	if saved.DocumentID != "" {
		pageAssetID = presentedPageAssetID(saved.DocumentID, saved.Page)
	}
	switch fact.Kind {
	case "checkpoint":
		return header, false, nil
	case "page_marks":
		marks := make([]annotationMark, 0, len(saved.Marks))
		for _, mark := range saved.Marks {
			if mark.ExpiresAtMS == nil || *mark.ExpiresAtMS > origin+header.AtMS {
				marks = append(marks, mark.relativeTo(origin))
			}
		}
		return pageMarksMoment{header, pageAssetID, saved.PresenterID, saved.Paused, marks}, len(marks) > 0, nil
	case "page_change":
		change, inked, err := annotationChangeRelativeTo(saved.Change, origin)
		return pageChangeMoment{header, pageAssetID, saved.PresenterID, change}, inked, err
	case "card":
		return cardMoment{header, saved.CardID, saved.SenderID, saved.Card}, true, nil
	case "pointer":
		samples := make([][3]float64, 0, len(saved.Samples))
		for _, sample := range saved.Samples {
			sample[0] -= float64(origin)
			if sample[0] >= 0 && sample[0] < float64(duration) {
				samples = append(samples, sample)
			}
		}
		if len(samples) == 0 {
			return nil, false, nil
		}
		return pointerMoment{header, saved.Surface, pageAssetID, saved.SharerID, saved.ParticipantID, saved.Name, saved.Color, samples}, true, nil
	default:
		return nil, false, fmt.Errorf("%w: unknown recorded moment %q", ErrInvalidCompletionSource, fact.Kind)
	}
}
