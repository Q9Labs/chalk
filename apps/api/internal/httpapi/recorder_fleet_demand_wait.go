package httpapi

import (
	"context"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

// Rechecking the authoritative query also catches scheduled starts becoming
// due, and works across API replicas without process-local notification state.
// An idle controller holds this wait almost all the time, so the recheck sets the
// demand query's steady rate. A new node takes far longer than 2 s to boot, so a
// faster recheck bought no capacity sooner.
const recorderFleetDemandRecheck = 2 * time.Second

func waitForRecorderFleetDemand(ctx context.Context, service RecorderFleetControllerService, key recorderfleet.PoolKey, demand recorderfleet.Demand, timeout, interval time.Duration) (recorderfleet.Demand, error) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return recorderfleet.Demand{}, ctx.Err()
		case <-timer.C:
			return demand, nil
		case <-ticker.C:
			var err error
			demand, err = service.GetDemand(ctx, key)
			if err != nil || demand.DesiredNodes > 0 {
				return demand, err
			}
		}
	}
}
