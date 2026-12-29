package mcpauth

import (
	"context"
	"log/slog"
	"time"
)

const (
	// ExpiryInterval is how often RunExpiry cleans up. Anyone on the internet can add requests and clients, so nothing about their
	// cleanup may wait for other traffic.
	ExpiryInterval = time.Hour
	// expiredRetention keeps codes and tokens a day past their end, so a late replay still revokes its grant, and gives a newly
	// registered client a day to be approved.
	expiredRetention = 24 * time.Hour
)

// DeleteExpired is one cleanup pass.
func (s Service) DeleteExpired(ctx context.Context) (Expired, error) {
	now := s.config.Now()
	return s.repository.DeleteExpired(ctx, now, now.Add(-expiredRetention))
}

// RunExpiry cleans up now and then every interval until ctx ends.
func (s Service) RunExpiry(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		deleted, err := s.DeleteExpired(ctx)
		switch {
		case ctx.Err() != nil:
			return
		case err != nil:
			slog.ErrorContext(ctx, "MCP OAuth cleanup failed", "event", "mcp.oauth.cleanup", "error", err)
		case deleted != Expired{}:
			slog.InfoContext(ctx, "MCP OAuth cleanup completed", "event", "mcp.oauth.cleanup", "requests", deleted.Requests, "clients", deleted.Clients, "codes", deleted.Codes, "tokens", deleted.Tokens)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
