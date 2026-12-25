package main

import (
	"testing"
	"testing/synctest"
)

// main closes the database pool once drain returns, and a webhook delivery in flight still has to record its result.
func TestDrainWaitsForTheWebhookDispatcher(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dispatcher := make(chan error, 1)
		drained := make(chan error, 1)
		go func() { drained <- serverResults{dispatcher: dispatcher}.drain(nil) }()
		synctest.Wait()
		select {
		case <-drained:
			t.Fatal("drain returned while the webhook dispatcher was running")
		default:
		}
		dispatcher <- nil
		if err := <-drained; err != nil {
			t.Error(err)
		}
	})
}
