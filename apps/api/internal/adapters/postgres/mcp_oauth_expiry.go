package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/mcpauth"
)

func (r MCPOAuthRepository) DeleteExpired(ctx context.Context, now, cutoff time.Time) (deleted mcpauth.Expired, err error) {
	queries := sqlc.New(r.pool)
	if deleted.Requests, err = queries.DeleteExpiredMCPOAuthRequests(ctx, pgTime(now)); err != nil {
		return deleted, fmt.Errorf("delete expired mcp oauth requests: %w", err)
	}
	if deleted.Codes, err = queries.DeleteExpiredMCPOAuthCodes(ctx, pgTime(cutoff)); err != nil {
		return deleted, fmt.Errorf("delete expired mcp oauth codes: %w", err)
	}
	if deleted.Tokens, err = queries.DeleteExpiredMCPOAuthTokens(ctx, pgTime(cutoff)); err != nil {
		return deleted, fmt.Errorf("delete expired mcp oauth tokens: %w", err)
	}
	if deleted.Clients, err = queries.DeleteUnusedMCPOAuthClients(ctx, pgTime(cutoff)); err != nil {
		return deleted, fmt.Errorf("delete unused mcp oauth clients: %w", err)
	}
	return deleted, nil
}
