package postgres

import (
	"context"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

func (r RecordingPipelineRepository) GetCaptureCapacity(ctx context.Context) (recordingpipeline.CaptureCapacity, error) {
	row, err := r.queries.GetCaptureCapacity(ctx)
	if err != nil {
		return recordingpipeline.CaptureCapacity{}, fmt.Errorf("get capture capacity: %w", err)
	}
	capacity := recordingpipeline.CaptureCapacity{SlotsTotal: int(row.SlotsTotal)}
	if row.ObservedAt.Valid {
		capacity.ObservedAt = &row.ObservedAt.Time
	}
	return capacity, nil
}

func (r RecordingPipelineRepository) ListHeldCaptureSlots(ctx context.Context, limit int) ([]recordingpipeline.HeldCaptureSlot, error) {
	rows, err := r.queries.ListHeldCaptureSlots(ctx, int32(limit))
	if err != nil {
		return nil, fmt.Errorf("list held capture slots: %w", err)
	}
	slots := make([]recordingpipeline.HeldCaptureSlot, 0, len(rows))
	for _, row := range rows {
		slots = append(slots, recordingpipeline.HeldCaptureSlot{
			JobID: id(row.ID), TenantID: id(row.TenantID), RecordingID: id(row.RecordingID), EpisodeID: id(row.EpisodeID),
			ClaimedAt: timestamp(row.ClaimedAt), LeaseExpiresAt: timestamp(row.LeaseExpiresAt),
		})
	}
	return slots, nil
}
