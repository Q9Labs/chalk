package observability

import (
	"context"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
)

func (q operationQuerier) ListRolesForSpaces(ctx context.Context, arg sqlc.ListRolesForSpacesParams) ([]sqlc.SpaceRole, error) {
	startedAt := time.Now()
	roles, err := q.next.ListRolesForSpaces(ctx, arg)
	LogOperation(ctx, q.logger, "db.query", "ListRolesForSpaces", startedAt, err)
	return roles, err
}
