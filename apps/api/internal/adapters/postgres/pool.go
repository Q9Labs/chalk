package postgres

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"go.opentelemetry.io/otel"
)

const (
	defaultMaxConnIdleTime = 30 * time.Minute
	defaultHealthCheck     = time.Minute
	defaultPingTimeout     = 5 * time.Second
	// A transaction left open by a stuck handler holds its locks and snapshot until Postgres ends it. No API
	// transaction waits on anything outside the database for this long, so Postgres ends such a session instead.
	idleInTransactionTimeout = "60s"
	// Postgres keeps a plan in the connection for each statement pgx has prepared on it, and pgx keeps 512 by
	// default, nearly every query the API has. In production (22 December 2026) that grew an API connection to
	// 30-40 MB on a 512 MB server, and PlanetScale killed the largest connections about 20 times a day. Replaying
	// a week of traffic, 64 holds the statements that repeat in 17 MB instead of 59.
	statementCacheCapacity = 64
	// A connection still grows with use, to 23-29 MB after an hour in production (24 December 2026), and the server
	// ends the largest ones when memory runs out. A young connection is a small one, and pgx only closes it between uses.
	maxConnLifetime       = 10 * time.Minute
	maxConnLifetimeJitter = 2 * time.Minute
	startRetryMin         = time.Second
	startRetryMax         = 15 * time.Second
)

// Open returns a pool once Postgres answers. A database that is away at start (a sleeping or failing-over
// instance) is waited for with a capped backoff until ctx ends, instead of exiting and leaving the supervisor
// to give up after its start limit. A bad configuration still fails at once.
func Open(ctx context.Context, cfg config.DatabaseConfig) (*pgxpool.Pool, error) {
	poolConfig, err := PoolConfig(cfg)
	if err != nil {
		return nil, err
	}

	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, fmt.Errorf("open postgres pool: %w", err)
	}

	for delay := startRetryMin; ; delay = min(delay*2, startRetryMax) {
		pingCtx, cancel := context.WithTimeout(ctx, defaultPingTimeout)
		err := pool.Ping(pingCtx)
		cancel()
		if err == nil {
			registerPoolMetrics(pool, otel.GetMeterProvider())
			return pool, nil
		}
		if ctx.Err() != nil {
			pool.Close()
			return nil, fmt.Errorf("ping postgres: %w", ctx.Err())
		}
		// The error text can carry the host, so only its class is logged.
		slog.Warn("postgres unavailable at start; retrying", "event", "postgres.unavailable_at_start", "error_class", fmt.Sprintf("%T", err), "retry_in", delay.String())
		select {
		case <-ctx.Done():
			pool.Close()
			return nil, fmt.Errorf("ping postgres: %w", ctx.Err())
		case <-time.After(delay):
		}
	}
}

func PoolConfig(cfg config.DatabaseConfig) (*pgxpool.Config, error) {
	poolConfig, err := pgxpool.ParseConfig(cfg.URL)
	if err != nil {
		return nil, fmt.Errorf("parse postgres url: %w", err)
	}

	if cfg.MaxConns <= 0 {
		return nil, fmt.Errorf("postgres max conns must be greater than zero")
	}
	if cfg.MinConns < 0 {
		return nil, fmt.Errorf("postgres min conns must be non-negative")
	}
	if cfg.MinConns > cfg.MaxConns {
		return nil, fmt.Errorf("postgres min conns cannot be greater than max conns")
	}

	poolConfig.MaxConns = cfg.MaxConns
	poolConfig.MinConns = cfg.MinConns
	poolConfig.MaxConnIdleTime = defaultMaxConnIdleTime
	poolConfig.HealthCheckPeriod = defaultHealthCheck
	poolConfig.MaxConnLifetime = maxConnLifetime
	poolConfig.MaxConnLifetimeJitter = maxConnLifetimeJitter
	poolConfig.PrepareConn = skipEndedConnection
	poolConfig.ConnConfig.StatementCacheCapacity = statementCacheCapacity
	runtimeParams := poolConfig.ConnConfig.RuntimeParams
	if _, set := runtimeParams["idle_in_transaction_session_timeout"]; !set {
		runtimeParams["idle_in_transaction_session_timeout"] = idleInTransactionTimeout
	}
	if _, set := runtimeParams["application_name"]; !set {
		runtimeParams["application_name"] = "chalk-api"
	}

	return poolConfig, nil
}

// skipEndedConnection makes the pool drop a connection the server ended while it lay idle and take another. pgx
// reads nothing from an idle connection and pings only one idle for over a second, so on a busy pool the next
// request would write to the ended connection and fail.
func skipEndedConnection(ctx context.Context, conn *pgx.Conn) (bool, error) {
	return !serverSpoke(conn.PgConn().Conn()) || conn.Ping(ctx) == nil, nil
}

// serverSpoke reports whether something from the server waits unread, be it a message or the end of the
// connection. It takes one system call and no wait. When it cannot tell, it says yes and a ping decides.
func serverSpoke(conn net.Conn) bool {
	if secure, ok := conn.(interface{ NetConn() net.Conn }); ok {
		conn = secure.NetConn()
	}
	socket, ok := conn.(syscall.Conn)
	if !ok {
		return true
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return true
	}
	spoke := true
	if err := raw.Read(func(fd uintptr) bool {
		_, _, err := syscall.Recvfrom(int(fd), make([]byte, 1), syscall.MSG_PEEK|syscall.MSG_DONTWAIT)
		spoke = !errors.Is(err, syscall.EAGAIN)
		return true
	}); err != nil {
		return true
	}
	return spoke
}
