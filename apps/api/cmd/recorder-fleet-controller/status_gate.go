package main

import (
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

// statusHeartbeat is how often an unchanged controller state is still logged at Info, so a quiet fleet shows
// the controller is alive. Between heartbeats an unchanged pass logs at Debug.
const statusHeartbeat = 5 * time.Minute

// reconciledState is what a "recorder fleet reconciled" line reports. Two passes with the same state say
// nothing new.
type reconciledState struct {
	action         recorderfleet.Action
	providerNodeID string
	admissionOpen  bool
	readyCapacity  int
	reason         string
	quarantined    int
}

// budgetState is what a "recorder fleet provider budget" line reports, without the reset and observation
// times, which advance on every provider response.
type budgetState struct {
	requests  uint64
	remaining int64
	limit     int64
}

// unknownBudget stands for a rate-limit header the provider has not sent yet.
const unknownBudget = -1

func budgetValue(value *uint64) int64 {
	if value == nil {
		return unknownBudget
	}
	return int64(*value)
}
