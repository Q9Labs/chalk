package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/episodechat"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// EpisodeChatRepository reads the chat Sync stores for an Episode. Each read is one read-only repeatable-read
// transaction, so a page's messages, files and reactions come from one snapshot.
type EpisodeChatRepository struct {
	db episodeChatDB
}

type episodeChatDB interface {
	BeginTx(context.Context, pgx.TxOptions) (pgx.Tx, error)
}

type episodeChatQuerier interface {
	GetEpisodeChatEpisode(context.Context, sqlc.GetEpisodeChatEpisodeParams) (pgtype.Timestamptz, error)
	GetEpisodeChatMessageSequence(context.Context, sqlc.GetEpisodeChatMessageSequenceParams) (int64, error)
	ListEpisodeChatMessages(context.Context, sqlc.ListEpisodeChatMessagesParams) ([]sqlc.ListEpisodeChatMessagesRow, error)
	ListEpisodeChatMessageAttachments(context.Context, sqlc.ListEpisodeChatMessageAttachmentsParams) ([]sqlc.ListEpisodeChatMessageAttachmentsRow, error)
	ListEpisodeChatMessageReactions(context.Context, sqlc.ListEpisodeChatMessageReactionsParams) ([]sqlc.ListEpisodeChatMessageReactionsRow, error)
	GetEpisodeChatAttachment(context.Context, sqlc.GetEpisodeChatAttachmentParams) (sqlc.GetEpisodeChatAttachmentRow, error)
}

func NewEpisodeChatRepository(db episodeChatDB) EpisodeChatRepository {
	return EpisodeChatRepository{db: db}
}

func (r EpisodeChatRepository) ListMessages(ctx context.Context, query episodechat.MessageQuery) (episodechat.MessageRows, error) {
	var result episodechat.MessageRows
	err := r.read(ctx, func(queries episodeChatQuerier) error {
		endedAt, err := episodeChatEnd(ctx, queries, query.TenantID, query.SpaceID, query.EpisodeID)
		if err != nil {
			return err
		}
		after, err := episodeChatCursorSequence(ctx, queries, query)
		if err != nil {
			return err
		}
		rows, err := queries.ListEpisodeChatMessages(ctx, sqlc.ListEpisodeChatMessagesParams{
			TenantID: uuid(query.TenantID), SpaceID: uuid(query.SpaceID), EpisodeID: uuid(query.EpisodeID),
			AfterSequence: after, RowLimit: int32(query.Limit),
		})
		if err != nil {
			return fmt.Errorf("list episode chat messages: %w", err)
		}
		messages, err := episodeChatMessages(ctx, queries, query, rows)
		if err != nil {
			return err
		}
		result = episodechat.MessageRows{EpisodeEndedAt: nullableTimestamp(endedAt), Messages: messages}
		return nil
	})
	return result, err
}

func (r EpisodeChatRepository) GetAttachment(ctx context.Context, key episodechat.AttachmentKey) (episodechat.AttachmentLookup, error) {
	var result episodechat.AttachmentLookup
	err := r.read(ctx, func(queries episodeChatQuerier) error {
		endedAt, err := episodeChatEnd(ctx, queries, key.TenantID, key.SpaceID, key.EpisodeID)
		if err != nil {
			return err
		}
		result.EpisodeEndedAt = nullableTimestamp(endedAt)
		row, err := queries.GetEpisodeChatAttachment(ctx, sqlc.GetEpisodeChatAttachmentParams{
			TenantID: uuid(key.TenantID), SpaceID: uuid(key.SpaceID), EpisodeID: uuid(key.EpisodeID), AttachmentID: uuid(key.AttachmentID),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("get episode chat attachment: %w", err)
		}
		result.Found = true
		result.Attachment = episodechat.StoredAttachment{
			Attachment: episodechat.Attachment{
				AttachmentID: key.AttachmentID, FileName: row.OriginalFilename, MIMEType: row.MimeType, ByteLength: row.ByteLength,
			},
			ObjectKey: row.ObjectKey, CleanupClaimed: row.CleanupClaimed,
		}
		return nil
	})
	return result, err
}

func (r EpisodeChatRepository) read(ctx context.Context, read func(episodeChatQuerier) error) error {
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return fmt.Errorf("begin episode chat read: %w", err)
	}
	defer tx.Rollback(ctx)
	if err := read(sqlc.New(tx)); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit episode chat read: %w", err)
	}
	return nil
}

func episodeChatEnd(ctx context.Context, queries episodeChatQuerier, tenantID, spaceID, episodeID utilities.ID) (pgtype.Timestamptz, error) {
	endedAt, err := queries.GetEpisodeChatEpisode(ctx, sqlc.GetEpisodeChatEpisodeParams{TenantID: uuid(tenantID), SpaceID: uuid(spaceID), EpisodeID: uuid(episodeID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return pgtype.Timestamptz{}, episodechat.ErrEpisodeNotFound
	}
	if err != nil {
		return pgtype.Timestamptz{}, fmt.Errorf("get episode for chat: %w", err)
	}
	return endedAt, nil
}

// episodeChatCursorSequence finds where the previous page ended. A cursor naming no message of this Episode is
// refused rather than read as the start, which would repeat the whole chat.
func episodeChatCursorSequence(ctx context.Context, queries episodeChatQuerier, query episodechat.MessageQuery) (int64, error) {
	if query.After.IsZero() {
		return 0, nil
	}
	sequence, err := queries.GetEpisodeChatMessageSequence(ctx, sqlc.GetEpisodeChatMessageSequenceParams{
		TenantID: uuid(query.TenantID), SpaceID: uuid(query.SpaceID), EpisodeID: uuid(query.EpisodeID), MessageID: uuid(query.After),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, pagination.ErrInvalidCursor
	}
	if err != nil {
		return 0, fmt.Errorf("get episode chat cursor: %w", err)
	}
	return sequence, nil
}

func episodeChatMessages(ctx context.Context, queries episodeChatQuerier, query episodechat.MessageQuery, rows []sqlc.ListEpisodeChatMessagesRow) ([]episodechat.Message, error) {
	messages := make([]episodechat.Message, 0, len(rows))
	if len(rows) == 0 {
		return messages, nil
	}
	sequences := make([]int64, 0, len(rows))
	messageIDs := make([]pgtype.UUID, 0, len(rows))
	bySequence := make(map[int64]int, len(rows))
	byMessage := make(map[utilities.ID]int, len(rows))
	for _, row := range rows {
		messageID := utilities.IDFromBytes(row.MessageID.Bytes)
		bySequence[row.Sequence], byMessage[messageID] = len(messages), len(messages)
		sequences, messageIDs = append(sequences, row.Sequence), append(messageIDs, row.MessageID)
		messages = append(messages, episodechat.Message{
			MessageID: messageID, Sequence: row.Sequence, CreatedAt: timestamp(row.CreatedAt), Text: row.MessageText,
			Sender: episodechat.Sender{
				ParticipantID: utilities.IDFromBytes(row.ParticipantID.Bytes), DisplayName: row.DisplayName,
				IdentityKind: row.IdentityKind, ExternalID: nullableText(row.ExternalID),
			},
			Attachments: []episodechat.Attachment{}, Reactions: []episodechat.Reaction{},
		})
	}
	attachments, err := queries.ListEpisodeChatMessageAttachments(ctx, sqlc.ListEpisodeChatMessageAttachmentsParams{
		TenantID: uuid(query.TenantID), SpaceID: uuid(query.SpaceID), EpisodeID: uuid(query.EpisodeID), MessageSequences: sequences,
	})
	if err != nil {
		return nil, fmt.Errorf("list episode chat attachments: %w", err)
	}
	for _, row := range attachments {
		index, ok := bySequence[row.MessageSequence]
		if !ok {
			continue
		}
		messages[index].Attachments = append(messages[index].Attachments, episodechat.Attachment{
			AttachmentID: utilities.IDFromBytes(row.AttachmentID.Bytes), FileName: row.OriginalFilename, MIMEType: row.MimeType, ByteLength: row.ByteLength,
		})
	}
	reactions, err := queries.ListEpisodeChatMessageReactions(ctx, sqlc.ListEpisodeChatMessageReactionsParams{
		TenantID: uuid(query.TenantID), SpaceID: uuid(query.SpaceID), MessageIds: messageIDs,
	})
	if err != nil {
		return nil, fmt.Errorf("list episode chat reactions: %w", err)
	}
	for _, row := range reactions {
		index, ok := byMessage[utilities.IDFromBytes(row.MessageID.Bytes)]
		if !ok {
			continue
		}
		participantID := utilities.IDFromBytes(row.ParticipantID.Bytes)
		message := &messages[index]
		// Rows arrive ordered by message, then emoji, so an emoji's Participants are consecutive.
		if last := len(message.Reactions) - 1; last >= 0 && message.Reactions[last].Emoji == row.Emoji {
			message.Reactions[last].ParticipantIDs = append(message.Reactions[last].ParticipantIDs, participantID)
			continue
		}
		message.Reactions = append(message.Reactions, episodechat.Reaction{Emoji: row.Emoji, ParticipantIDs: []utilities.ID{participantID}})
	}
	return messages, nil
}
