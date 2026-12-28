package postgres

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type recordingPresentationCompletionQuerier interface {
	GetRecordingPresentationCompletionSource(context.Context, sqlc.GetRecordingPresentationCompletionSourceParams) (sqlc.GetRecordingPresentationCompletionSourceRow, error)
	ListRecordingMoments(context.Context, sqlc.ListRecordingMomentsParams) ([]sqlc.ListRecordingMomentsRow, error)
	ListRecordingPresentedFiles(context.Context, sqlc.ListRecordingPresentedFilesParams) ([]sqlc.ListRecordingPresentedFilesRow, error)
	ListRecordingPresentationWhiteboardTail(context.Context, sqlc.ListRecordingPresentationWhiteboardTailParams) ([]sqlc.ListRecordingPresentationWhiteboardTailRow, error)
}

type RecordingPresentationCompletionSourceRepository struct {
	queries recordingPresentationCompletionQuerier
}

func NewRecordingPresentationCompletionSourceRepository(queries recordingPresentationCompletionQuerier) RecordingPresentationCompletionSourceRepository {
	return RecordingPresentationCompletionSourceRepository{queries: queries}
}

func (repository RecordingPresentationCompletionSourceRepository) LoadCompletionSource(ctx context.Context, authority recordingpresentation.CompletionAuthority) (recordingpresentation.CompletionSource, error) {
	if repository.queries == nil {
		return recordingpresentation.CompletionSource{}, recordingpresentation.ErrCompletionSourceNotFound
	}
	if err := authority.Validate(); err != nil {
		return recordingpresentation.CompletionSource{}, err
	}
	row, err := repository.queries.GetRecordingPresentationCompletionSource(ctx, sqlc.GetRecordingPresentationCompletionSourceParams{
		JobID: uuid(authority.JobID), AttemptCount: int32(authority.AttemptCount),
		FencingGeneration: authority.FencingGeneration, CaptureEpoch: authority.CaptureEpoch,
		EnvelopeDigest: authority.EnvelopeDigest, LeaseToken: authority.LeaseToken, LeaseOwner: authority.LeaseOwner,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return recordingpresentation.CompletionSource{}, recordingpresentation.ErrCompletionSourceNotFound
	}
	if err != nil {
		return recordingpresentation.CompletionSource{}, fmt.Errorf("load recording presentation completion source: %w", err)
	}
	source, err := mapRecordingPresentationCompletionSource(row)
	if err != nil {
		return recordingpresentation.CompletionSource{}, err
	}
	receipts, err := repository.queries.ListRecordingPresentationWhiteboardTail(ctx, sqlc.ListRecordingPresentationWhiteboardTailParams{
		TenantID: row.TenantID, SpaceID: row.SpaceID, EpisodeID: row.EpisodeID,
		CaptureReadyAt: row.CaptureReadyAt, EndedAt: row.EndedAt,
	})
	if err != nil {
		return recordingpresentation.CompletionSource{}, fmt.Errorf("load recording presentation whiteboard: %w", err)
	}
	if source.WhiteboardTailEvents, err = mapWhiteboardTail(receipts); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("tail whiteboard events", err)
	}
	presented, err := repository.queries.ListRecordingPresentedFiles(ctx, sqlc.ListRecordingPresentedFilesParams{
		TenantID: row.TenantID, RecordingID: row.RecordingID,
	})
	if err != nil {
		return recordingpresentation.CompletionSource{}, fmt.Errorf("load recording presented files: %w", err)
	}
	source.PresentedFiles = mapPresentedFiles(presented)
	moments, err := repository.queries.ListRecordingMoments(ctx, sqlc.ListRecordingMomentsParams{TenantID: row.TenantID, RecordingID: row.RecordingID})
	if err != nil {
		return recordingpresentation.CompletionSource{}, fmt.Errorf("load recording moments: %w", err)
	}
	for _, moment := range moments {
		source.LiveMoments = append(source.LiveMoments, recordingpresentation.LiveMomentFact{AtMS: moment.AtMs, Kind: moment.Kind, Moment: moment.Moment})
	}
	if row.ControlHistoryRemoved {
		return recordingpresentation.RestoreAttendance(source)
	}
	return source, nil
}

func mapPresentedFiles(rows []sqlc.ListRecordingPresentedFilesRow) []recordingpresentation.PresentedFileFact {
	facts := make([]recordingpresentation.PresentedFileFact, 0, len(rows))
	for _, row := range rows {
		fact := recordingpresentation.PresentedFileFact{
			AtMS: row.AtMs, Page: row.Page.Int32, StartedAtMS: row.StartedAtMs.Int64, ImageKey: row.ImageKey.String,
		}
		if row.DocumentID.Valid {
			fact.DocumentID = utilities.IDFromBytes(row.DocumentID.Bytes).String()
		}
		if row.Zoom.Valid && row.Zoom.Int32 != recordingpresentation.WholePageZoom {
			fact.View = &recordingpresentation.PageView{Zoom: row.Zoom.Int32}
			if row.ViewX.Valid && row.ViewY.Valid {
				fact.View.Center = &recordingpresentation.PagePoint{X: row.ViewX.Int32, Y: row.ViewY.Int32}
			}
		}
		facts = append(facts, fact)
	}
	return facts
}

func mapRecordingPresentationCompletionSource(row sqlc.GetRecordingPresentationCompletionSourceRow) (recordingpresentation.CompletionSource, error) {
	var profile recordingpresentation.Profile
	if err := strictCompletionJSON(row.Profile, &profile); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("profile", err)
	}
	var originControl []completionControlEventWire
	if err := strictCompletionJSON(row.EpisodeControlEvents, &originControl); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("origin control events", err)
	}
	var tailControl []completionControlEventWire
	if err := strictCompletionJSON([]byte(row.EpisodeControlTailEventsJson), &tailControl); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("tail control events", err)
	}
	var initialChat []completionChatMessageWire
	if err := strictCompletionJSON(row.InitialChatMessages, &initialChat); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("initial chat", err)
	}
	var tailChat []completionChatMessageWire
	if err := strictCompletionJSON([]byte(row.ChatTailMessagesJson), &tailChat); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("tail chat", err)
	}
	var originWhiteboard []completionWhiteboardEventWire
	if err := strictCompletionJSON(row.WhiteboardEvents, &originWhiteboard); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("origin whiteboard events", err)
	}
	var whiteboardFiles []completionWhiteboardFileWire
	if err := strictCompletionJSON([]byte(row.WhiteboardFilesJson), &whiteboardFiles); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("whiteboard files", err)
	}
	var plans []completionCapturePlanWire
	if err := strictCompletionJSON([]byte(row.CapturePlansJson), &plans); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("capture plans", err)
	}
	// Captures that started before the retention budget can already exceed it.
	// Export the media rather than retrying an optional sidecar that cannot fit.
	var annotation []recordingpresentation.ScreenAnnotationFact
	if !row.ScreenAnnotationOverflow.Bool {
		if err := strictCompletionJSON([]byte(row.ScreenAnnotationJson), &annotation); err != nil {
			return recordingpresentation.CompletionSource{}, completionSourceError("screen annotation", err)
		}
	}
	var reactions []completionReactionWire
	if err := strictCompletionJSON([]byte(row.ReactionsJson), &reactions); err != nil {
		return recordingpresentation.CompletionSource{}, completionSourceError("reactions", err)
	}

	source := recordingpresentation.CompletionSource{
		PresentationHandle: utilities.IDFromBytes(row.PresentationHandle.Bytes),
		TenantID:           utilities.IDFromBytes(row.TenantID.Bytes), SpaceID: utilities.IDFromBytes(row.SpaceID.Bytes),
		EpisodeID: utilities.IDFromBytes(row.EpisodeID.Bytes), RecordingID: utilities.IDFromBytes(row.RecordingID.Bytes),
		CaptureEpoch: row.CaptureEpoch, CaptureReadyAt: timestamp(row.CaptureReadyAt), DurationMillis: row.DurationMillis,
		Profile: profile, SpaceName: row.SpaceName, ScreenAnnotation: annotation,
		EpisodeControlStartRevision:  row.EpisodeControlStartRevision,
		EpisodeControlOriginRevision: row.EpisodeControlEndRevision,
		ChatStartSequence:            row.ChatStartSequence,
		WhiteboardStartRevision:      row.WhiteboardStartRevision, WhiteboardOriginRevision: row.WhiteboardEndRevision,
		CapturePlanStartRevision: row.CapturePlanStartRevision,
		BaselineControlState:     append(json.RawMessage(nil), row.EpisodeFoldedState...),
	}
	if row.ChatRetainedFloorSequence.Valid {
		value := row.ChatRetainedFloorSequence.Int64
		source.ChatRetainedFloorSequence = &value
	}
	if len(row.WhiteboardSnapshot) > 0 {
		var snapshot completionWhiteboardSnapshotWire
		if err := strictCompletionJSON(row.WhiteboardSnapshot, &snapshot); err != nil {
			return recordingpresentation.CompletionSource{}, completionSourceError("whiteboard snapshot", err)
		}
		source.InitialWhiteboard = &recordingpresentation.WhiteboardSnapshotFact{
			SceneID: snapshot.SceneID, Revision: snapshot.Revision, Presenting: snapshot.Presenting,
			AppState: append(json.RawMessage(nil), snapshot.AppState...), Elements: cloneRawMessages(snapshot.Elements),
		}
	}

	if row.SchemaVersion != recordingpresentation.SchemaVersion || row.ProfileVersion != profile.Version ||
		!row.CaptureReadyAt.Valid || !row.EndedAt.Valid ||
		!timestamp(row.EndedAt).Equal(timestamp(row.CaptureReadyAt).Add(time.Duration(row.DurationMillis)*time.Millisecond)) {
		return recordingpresentation.CompletionSource{}, recordingpresentation.ErrInvalidCompletionSource
	}
	for _, value := range originControl {
		source.EpisodeControlOriginEvents = append(source.EpisodeControlOriginEvents, mapControlEventFact(value))
	}
	for _, value := range tailControl {
		source.EpisodeControlTailEvents = append(source.EpisodeControlTailEvents, mapControlEventFact(value))
	}
	var err error
	if tenants.RecordingChat(row.RecordingChat) == tenants.RecordingChatHidden {
		initialChat, tailChat = nil, nil
	}
	source.InitialChatMessages, err = mapChatMessageFacts(initialChat)
	if err != nil {
		return recordingpresentation.CompletionSource{}, err
	}
	source.ChatTailMessages, err = mapChatMessageFacts(tailChat)
	if err != nil {
		return recordingpresentation.CompletionSource{}, err
	}
	source.WhiteboardOriginEvents = mapWhiteboardEventFacts(originWhiteboard)
	source.WhiteboardFiles, err = mapWhiteboardFileFacts(whiteboardFiles)
	if err != nil {
		return recordingpresentation.CompletionSource{}, err
	}
	source.CapturePlans, err = mapCapturePlanFacts(plans, row.CaptureEpoch)
	if err != nil {
		return recordingpresentation.CompletionSource{}, err
	}
	for _, value := range reactions {
		source.Reactions = append(source.Reactions, recordingpresentation.ReactionFact{
			ID: value.ID, ParticipantID: value.ParticipantID, ParticipantGeneration: value.ParticipantGeneration,
			DisplayName: value.DisplayName, Value: value.Value, OccurredAt: value.OccurredAt, ExpiresAt: value.ExpiresAt,
		})
	}
	return source, nil
}

func mapControlEventFact(value completionControlEventWire) recordingpresentation.ControlEventFact {
	return recordingpresentation.ControlEventFact{Revision: value.Revision, Name: value.Name, Payload: append(json.RawMessage(nil), value.Payload...), CreatedAt: value.CreatedAt}
}

func mapChatMessageFacts(values []completionChatMessageWire) ([]recordingpresentation.ChatMessageFact, error) {
	result := make([]recordingpresentation.ChatMessageFact, 0, len(values))
	for _, value := range values {
		fact := recordingpresentation.ChatMessageFact{
			ID: value.ID, Sequence: value.Sequence, ParticipantID: value.ParticipantID,
			ParticipantGeneration: value.ParticipantGeneration, DisplayName: value.DisplayName,
			Text: value.Text, CreatedAt: value.CreatedAt,
			Attachments: make([]recordingpresentation.ChatAttachmentFact, 0, len(value.Attachments)),
		}
		for _, attachment := range value.Attachments {
			etag := attachment.ObjectETag
			if etag == "" {
				etag = attachment.ImmutableObjectIdentity
			}
			object, err := completionObjectFact(attachment.ObjectKey, etag, attachment.MIMEType, attachment.ByteLength, attachment.SHA256)
			if err != nil {
				return nil, err
			}
			fact.Attachments = append(fact.Attachments, recordingpresentation.ChatAttachmentFact{ID: attachment.ID, FileName: attachment.FileName, Object: object})
		}
		result = append(result, fact)
	}
	return result, nil
}

func completionObjectFact(key, etag, contentType string, byteSize int64, digestHex string) (recordingpresentation.ObjectFact, error) {
	digest, err := hex.DecodeString(digestHex)
	if err != nil || len(digest) != 32 {
		return recordingpresentation.ObjectFact{}, recordingpresentation.ErrObjectFactsMismatch
	}
	return recordingpresentation.ObjectFact{Key: key, ETag: etag, ContentType: contentType, ByteSize: byteSize, SHA256: digest}, nil
}

func strictCompletionJSON[T any](payload []byte, destination *T) error {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("recording presentation source contains trailing JSON")
		}
		return err
	}
	return nil
}

func cloneRawMessages(values []json.RawMessage) []json.RawMessage {
	result := make([]json.RawMessage, len(values))
	for index := range values {
		result[index] = append(json.RawMessage(nil), values[index]...)
	}
	return result
}

func completionSourceError(field string, err error) error {
	return fmt.Errorf("%w: decode %s: %v", recordingpresentation.ErrInvalidCompletionSource, field, err)
}
