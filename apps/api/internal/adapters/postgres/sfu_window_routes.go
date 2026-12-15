package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

type sfuWindowDirectoryQueries interface {
	ListRoutableSFUWindowNodes(context.Context, string) ([]sqlc.ListRoutableSFUWindowNodesRow, error)
}

func ListSFUWindowRoutes(ctx context.Context, queries sfuWindowDirectoryQueries, application string) ([]sfufleet.Route, error) {
	rows, err := queries.ListRoutableSFUWindowNodes(ctx, application)
	if err != nil {
		return nil, err
	}
	routes := make([]sfufleet.Route, 0, len(rows))
	for _, row := range rows {
		if row.ControlAddress == nil {
			return nil, errors.New("routable SFU window node has no control address")
		}
		routes = append(routes, sfufleet.Route{
			ID: row.ID, Address: *row.ControlAddress, Accepting: row.Phase == string(sfufleet.Serving),
			Region: row.Region.String, Standing: row.Standing,
		})
	}
	return routes, nil
}

// ReadSFUWindowGrowth reads the window controller's last word on adding room for the application, as of now.
func ReadSFUWindowGrowth(ctx context.Context, queries sqlc.Querier, application string, now time.Time) (sfufleet.Growth, error) {
	row, err := queries.ReadSFUWindowGrowth(ctx, sqlc.ReadSFUWindowGrowthParams{
		ApplicationID: application, FreshAfter: timestamptzValue(now.Add(-sfufleet.GrowthFreshness)),
	})
	if err != nil {
		return sfufleet.Growth{}, err
	}
	return sfufleet.Growth{CanGrow: row.CanGrow, NewestStart: row.NewestStart.Time}, nil
}
