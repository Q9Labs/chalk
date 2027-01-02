package postgres

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestEpisodeReadsTakeOneDatabaseTrip(t *testing.T) {
	f := newEpisodeReadFixture(t, 1)
	for name, read := range map[string]func(context.Context) error{"GetEpisode": f.get, "ListEpisodes": f.list} {
		// The first use of a statement on a connection can add a trip.
		if err := read(f.ctx); err != nil {
			t.Fatal(err)
		}
		f.trips.take()
		if err := read(f.ctx); err != nil {
			t.Fatal(err)
		}
		if trips := f.trips.take(); trips != 1 {
			t.Errorf("%s took %d database trips, want 1", name, trips)
		}
	}
}

func TestEpisodeReadsReturnTheStoredRowsInOrder(t *testing.T) {
	f := newEpisodeReadFixture(t, 1)
	if _, err := f.repository.GetEpisode(f.ctx, f.tenantID, f.spaceID, accountTenantIntegrationID(t)); !errors.Is(err, episodes.ErrEpisodeNotFound) {
		t.Fatalf("a missing Episode = %v, want ErrEpisodeNotFound", err)
	}

	var listed []utilities.ID
	var cursor *pagination.Cursor
	for _, want := range []int{2, 2, 1} {
		page, err := pagination.NewPageRequest(2, cursor)
		if err != nil {
			t.Fatal(err)
		}
		list, err := f.repository.ListEpisodes(f.ctx, f.tenantID, f.spaceID, page)
		if err != nil {
			t.Fatal(err)
		}
		if len(list.Episodes) != want || list.Page.HasMore != (want == 2) || (list.Page.NextCursor != nil) != (want == 2) {
			t.Fatalf("a page has %d Episodes, more %t and cursor %v, want %d Episodes", len(list.Episodes), list.Page.HasMore, list.Page.NextCursor, want)
		}
		for _, item := range list.Episodes {
			listed = append(listed, item.ID)
			got, err := f.repository.GetEpisode(f.ctx, f.tenantID, f.spaceID, item.ID)
			if err != nil {
				t.Fatal(err)
			}
			if string(got.Metadata) != `{"title": "Stand-up"}` || got.Status != episodes.EpisodeStatusEnded || got.EndReason == nil || *got.EndReason != "host_ended" || !got.EndedAt.IsZero() ||
				!got.CreatedAt.Equal(item.CreatedAt) || got.TenantID != f.tenantID || got.SpaceID != f.spaceID {
				t.Fatalf("GetEpisode = %+v, want the stored row", got)
			}
		}
		cursor = list.Page.NextCursor
	}
	if len(listed) != len(f.newestFirst) {
		t.Fatalf("listed %v, want %v", listed, f.newestFirst)
	}
	for i := range listed {
		if listed[i] != f.newestFirst[i] {
			t.Fatalf("listed %v, want %v", listed, f.newestFirst)
		}
	}
}

// A migration's lock on the table must cost each read a short wait and nothing else. Reads that fail on a connection
// for the second time matter as much as the first, because pgx forgets a statement that failed.
func TestEpisodeReadsBehindATableLockGiveUpAndKeepTheirConnections(t *testing.T) {
	const readers = 4
	f := newEpisodeReadFixture(t, readers)
	readAll := func(read func(context.Context) error) []error {
		errs := make([]error, readers)
		var group sync.WaitGroup
		for i := range readers {
			group.Go(func() { errs[i] = read(f.ctx) })
		}
		group.Wait()
		return errs
	}
	backends := func() map[uint32]bool {
		pids := map[uint32]bool{}
		for _, conn := range f.pool.AcquireAllIdle(f.ctx) {
			pids[conn.Conn().PgConn().PID()] = true
			conn.Release()
		}
		return pids
	}
	held := make([]*pgxpool.Conn, readers)
	for i := range held {
		var err error
		if held[i], err = f.pool.Acquire(f.ctx); err != nil {
			t.Fatal(err)
		}
	}
	for _, conn := range held {
		conn.Release()
	}
	before := backends()

	unlock := f.lockTable(t)
	for _, read := range []func(context.Context) error{f.get, f.list, f.get} {
		started := time.Now()
		for _, err := range readAll(read) {
			var refused *pgconn.PgError
			if !errors.Is(err, episodes.ErrLockWait) || !errors.As(err, &refused) || refused.Code != "55P03" {
				t.Errorf("a read behind the lock = %v, want a retryable lock timeout", err)
			}
		}
		if waited := time.Since(started); waited > 1500*time.Millisecond {
			t.Errorf("reads behind the lock gave up after %s, want about 750 ms", waited)
		}
	}
	unlock()

	for _, err := range append(readAll(f.get), readAll(f.list)...) {
		if err != nil {
			t.Errorf("a read after the lock = %v", err)
		}
	}
	after := backends()
	for pid := range before {
		if !after[pid] {
			t.Errorf("the pool lost connection %d to a read that waited for a lock", pid)
		}
	}
	// The limit belongs to the read, so the next user of the connection must not inherit it.
	var limit string
	if err := f.pool.QueryRow(f.ctx, `show lock_timeout`).Scan(&limit); err != nil || limit != "0" {
		t.Errorf("lock_timeout after a read = %q (%v), want 0", limit, err)
	}
}

func TestEpisodeReadsEndWithTheirCaller(t *testing.T) {
	f := newEpisodeReadFixture(t, 1)
	unlock := f.lockTable(t)
	for name, read := range map[string]func(context.Context) error{"GetEpisode": f.get, "ListEpisodes": f.list} {
		ctx, cancel := context.WithTimeout(f.ctx, 100*time.Millisecond)
		started := time.Now()
		err := read(ctx)
		cancel()
		if waited := time.Since(started); !errors.Is(err, context.DeadlineExceeded) || waited > 600*time.Millisecond {
			t.Errorf("%s with a deadline of 100 ms = %v after %s", name, err, waited)
		}

		ctx, cancel = context.WithCancel(f.ctx)
		time.AfterFunc(100*time.Millisecond, cancel)
		if err := read(ctx); !errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s of a caller that left = %v, want a cancellation", name, err)
		}
	}
	unlock()
	if err := f.get(f.ctx); err != nil {
		t.Fatalf("a read after the callers left = %v", err)
	}
}

// The read's own deadline starts once it has a connection. Only the caller limits the wait for a busy pool.
func TestEpisodeReadWaitsForABusyPoolPastItsOwnDeadline(t *testing.T) {
	f := newEpisodeReadFixture(t, 1)
	busy, err := f.pool.Acquire(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(2300*time.Millisecond, busy.Release)
	if err := f.get(f.ctx); err != nil {
		t.Fatalf("a read that waited 2.3 s for a connection = %v", err)
	}
}
