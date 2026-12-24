package postgres

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	// ErrHostLeaseHeld means another host runs this environment now, so this one must not start it.
	ErrHostLeaseHeld = errors.New("another host holds the lease and is alive")
	// ErrHostLeaseLost means another host took the lease over, so this one must stop.
	ErrHostLeaseLost = errors.New("another host took the lease over")
)

// HostLease is the single host_lease row, which one managed host holds while it runs the API and Sync.
//
// A holder proves it is alive by changing beat. Another host watches beat with its own clock and takes the lease only
// after Silence without a change, so two hosts whose clocks disagree still agree on who is alive. It is a row and not an
// advisory lock because the API's database URL goes through PgBouncer, which does not keep a session's locks.
type HostLease struct {
	Pool *pgxpool.Pool
	// Holder names the host, and StartID one start of its lease process. A host gets its own lease back at once, and its
	// newer start ends an older one, so two hosts cloned with one identity cannot both keep it.
	Holder, StartID string
	// Renew is how often the holder changes beat. Silence must be several times longer, so one slow write loses nothing.
	Renew, Silence time.Duration
}

const hostLeaseQueryTimeout = 5 * time.Second

// Claim returns once this host holds the lease, or ErrHostLeaseHeld as soon as it sees another host's beat change. It
// waits for a database that is away until ctx ends, and time without an answer never counts as another host's silence.
func (l HostLease) Claim(ctx context.Context) error {
	var seenHolder string
	var seenBeat int64
	var silentSince time.Time
	for {
		holder, beat, err := l.take(ctx, seenHolder, seenBeat, !silentSince.IsZero() && time.Since(silentSince) >= l.Silence)
		switch {
		case err != nil:
			slog.Warn("host lease could not be read; retrying", "event", "host_lease.unavailable", "error_class", fmt.Sprintf("%T", err))
			silentSince = time.Time{}
		case holder == l.Holder:
			return nil
		case silentSince.IsZero() && seenHolder == "":
			slog.Info("another host holds the lease; watching whether it is alive", "event", "host_lease.watching", "silence", l.Silence.String())
			seenHolder, seenBeat, silentSince = holder, beat, time.Now()
		case holder != seenHolder || beat != seenBeat:
			return ErrHostLeaseHeld
		case silentSince.IsZero():
			silentSince = time.Now()
		}
		if err := sleepOrDone(ctx, l.Renew/4); err != nil {
			return err
		}
	}
}

// take claims a lease that is free, already this host's, or, once silent, still exactly as it was last seen. Otherwise it
// returns who holds it.
func (l HostLease) take(ctx context.Context, seenHolder string, seenBeat int64, silent bool) (string, int64, error) {
	ctx, cancel := context.WithTimeout(ctx, hostLeaseQueryTimeout)
	defer cancel()
	var holder string
	var beat int64
	err := l.Pool.QueryRow(ctx, `
update host_lease set holder = $1, start_id = $2, beat = beat + 1, renewed_at = now()
where holder in ('', $1) or ($3 and holder = $4 and beat = $5)
returning holder, beat`, l.Holder, l.StartID, silent, seenHolder, seenBeat).Scan(&holder, &beat)
	if errors.Is(err, pgx.ErrNoRows) {
		err = l.Pool.QueryRow(ctx, `select holder, beat from host_lease`).Scan(&holder, &beat)
	}
	return holder, beat, err
}

// Hold keeps the lease until ctx ends or another host has taken it, which returns ErrHostLeaseLost. A database that is
// away does not end it, because calls survive a short outage. If only this host is cut off, another host may take the
// lease after Silence, and this one learns that at its first renewal once the database answers again.
func (l HostLease) Hold(ctx context.Context) error {
	for {
		if err := sleepOrDone(ctx, l.Renew); err != nil {
			return nil
		}
		held, err := l.write(ctx, `update host_lease set beat = beat + 1, renewed_at = now() where holder = $1 and start_id = $2`)
		if err != nil {
			slog.Warn("host lease could not be renewed; retrying", "event", "host_lease.unavailable", "error_class", fmt.Sprintf("%T", err))
		} else if !held {
			return ErrHostLeaseLost
		}
	}
}

// Release frees the lease, so a planned move to another host does not wait for Silence. It leaves another host's lease alone.
func (l HostLease) Release(ctx context.Context) error {
	_, err := l.write(ctx, `update host_lease set holder = '', renewed_at = now() where holder = $1 and start_id = $2`)
	return err
}

func (l HostLease) write(ctx context.Context, sql string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, hostLeaseQueryTimeout)
	defer cancel()
	tag, err := l.Pool.Exec(ctx, sql, l.Holder, l.StartID)
	return tag.RowsAffected() == 1, err
}

func sleepOrDone(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
