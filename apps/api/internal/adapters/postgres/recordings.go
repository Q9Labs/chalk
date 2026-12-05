package postgres

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type RecordingRepository struct {
	queries    recordingQuerier
	transactor recordingTransactor
}

type recordingTransactor interface {
	Begin(context.Context) (pgx.Tx, error)
}

type recordingQuerier interface {
	GetTenantRecording(ctx context.Context, arg sqlc.GetTenantRecordingParams) (sqlc.Recording, error)
	ListTenantRecordings(ctx context.Context, arg sqlc.ListTenantRecordingsParams) ([]sqlc.Recording, error)
	ListTenantSpaceRecordings(ctx context.Context, arg sqlc.ListTenantSpaceRecordingsParams) ([]sqlc.Recording, error)
	ClaimRecordingTranscriptionCleanupJob(ctx context.Context, arg sqlc.ClaimRecordingTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
	CompleteTranscriptionCleanupJob(ctx context.Context, arg sqlc.CompleteTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
	RetryTranscriptionCleanupJob(ctx context.Context, arg sqlc.RetryTranscriptionCleanupJobParams) (sqlc.TranscriptionCleanupJob, error)
}

func NewRecordingRepositoryWithPool(queries recordingQuerier, transactor recordingTransactor) RecordingRepository {
	return RecordingRepository{queries: queries, transactor: transactor}
}

func (r RecordingRepository) Get(ctx context.Context, tenantID utilities.ID, recordingID utilities.ID) (recordings.Recording, error) {
	recording, err := r.queries.GetTenantRecording(ctx, sqlc.GetTenantRecordingParams{
		TenantID: uuid(tenantID),
		ID:       uuid(recordingID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return recordings.Recording{}, recordings.ErrRecordingNotFound
	}
	if err != nil {
		return recordings.Recording{}, fmt.Errorf("get recording: %w", err)
	}

	return mapRecording(recording), nil
}

func (r RecordingRepository) List(ctx context.Context, tenantID utilities.ID, spaceID utilities.ID, episodeID utilities.ID, page pagination.PageRequest) (recordings.RecordingList, error) {
	var rows []sqlc.Recording
	var err error
	if spaceID.IsZero() {
		rows, err = r.queries.ListTenantRecordings(ctx, listTenantRecordingsParams(tenantID, spaceID, episodeID, page))
	} else {
		rows, err = r.queries.ListTenantSpaceRecordings(ctx, listTenantSpaceRecordingsParams(tenantID, spaceID, episodeID, page))
	}
	if err != nil {
		return recordings.RecordingList{}, fmt.Errorf("list recordings: %w", err)
	}

	size := page.Size()
	hasMore := len(rows) > size
	if hasMore {
		rows = rows[:size]
	}

	list := recordings.RecordingList{
		Recordings: make([]recordings.Recording, 0, len(rows)),
		Page:       pagination.Page{PageSize: size, HasMore: hasMore},
	}
	for _, row := range rows {
		list.Recordings = append(list.Recordings, mapRecording(row))
	}
	if hasMore && len(list.Recordings) > 0 {
		last := list.Recordings[len(list.Recordings)-1]
		list.Page.NextCursor = &pagination.Cursor{CreatedAt: last.CreatedAt, ID: last.ID}
	}

	return list, nil
}

func listTenantRecordingsParams(tenantID utilities.ID, spaceID utilities.ID, episodeID utilities.ID, page pagination.PageRequest) sqlc.ListTenantRecordingsParams {
	cursor := page.Cursor()
	params := sqlc.ListTenantRecordingsParams{
		TenantID:  uuid(tenantID),
		SpaceID:   uuid(spaceID),
		EpisodeID: uuid(episodeID),
		PageSize:  int32(page.Size() + 1),
	}
	if cursor == nil {
		return params
	}

	params.CursorSet = true
	params.CursorCreatedAt = pgtype.Timestamptz{Time: cursor.CreatedAt, Valid: true}
	params.CursorID = uuid(cursor.ID)
	return params
}

func listTenantSpaceRecordingsParams(tenantID utilities.ID, spaceID utilities.ID, episodeID utilities.ID, page pagination.PageRequest) sqlc.ListTenantSpaceRecordingsParams {
	cursor := page.Cursor()
	params := sqlc.ListTenantSpaceRecordingsParams{
		TenantID:  uuid(tenantID),
		SpaceID:   uuid(spaceID),
		EpisodeID: uuid(episodeID),
		PageSize:  int32(page.Size() + 1),
	}
	if cursor == nil {
		return params
	}

	params.CursorSet = true
	params.CursorCreatedAt = pgtype.Timestamptz{Time: cursor.CreatedAt, Valid: true}
	params.CursorID = uuid(cursor.ID)
	return params
}

func mapRecording(recording sqlc.Recording) recordings.Recording {
	return recordings.Recording{
		ID:                 utilities.IDFromBytes(recording.ID.Bytes),
		TenantID:           utilities.IDFromBytes(recording.TenantID.Bytes),
		SpaceID:            utilities.IDFromBytes(recording.SpaceID.Bytes),
		EpisodeID:          utilities.IDFromBytes(recording.EpisodeID.Bytes),
		Status:             recording.Status,
		StorageProvider:    recording.StorageProvider,
		StorageKey:         nullableText(recording.StorageKey),
		StorageContentType: nullableText(recording.StorageContentType),
		StorageSize:        nullableInt64Ptr(recording.StorageSize),
		StorageChecksum:    append([]byte(nil), recording.StorageChecksum...),
		Duration:           time.Duration(nullableInt64(recording.DurationMillis)) * time.Millisecond,
		CompletedAt:        nullableTimestamp(recording.CompletedAt),
		FailureCode:        nullableText(recording.FailureCode),
		Metadata:           jsonRaw(recording.Metadata),
		DeletedAt:          nullableTimestamp(recording.DeletedAt),
		DeletedBy:          nullableText(recording.DeletedBy),
		UpdatedAt:          timestamp(recording.UpdatedAt),
		CreatedAt:          timestamp(recording.CreatedAt),
	}
}

var _ recordings.Repository = RecordingRepository{}
