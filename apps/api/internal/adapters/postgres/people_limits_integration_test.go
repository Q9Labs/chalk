package postgres

import (
	"fmt"
	"strings"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/peoplelimits"
)

// The database spells out two people limits of its own. Each must be the contract's number.
func TestDatabasePeopleLimitsMatchTheContract(t *testing.T) {
	pool := settingsPool(t)
	var reseat, reservation string
	if err := pool.QueryRow(t.Context(), `select
		(select prosrc from pg_proc where oid = 'transition_participant_join_seat(uuid,uuid,uuid,uuid,bigint,text,text)'::regprocedure),
		(select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'recording_reservations'::regclass and contype = 'c' and conname like '%participant_count%')`).Scan(&reseat, &reservation); err != nil {
		t.Fatal(err)
	}
	if want := fmt.Sprintf("status in ('joining','active','leaving')) < %d;", peoplelimits.Seats); !strings.Contains(reseat, want) {
		t.Errorf("transition_participant_join_seat does not stop at %d seats", peoplelimits.Seats)
	}
	if want := fmt.Sprintf("participant_count <= %d)", peoplelimits.RecordingPlan); !strings.Contains(reservation, want) {
		t.Errorf("recording_reservations allows %s, want at most %d people", reservation, peoplelimits.RecordingPlan)
	}
}
