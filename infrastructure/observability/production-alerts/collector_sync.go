package main

import (
	"context"
	"net/http"
)

// Sync serves on one of these ports, and a deploy moves it to the other.
var syncReadinessURLs = []string{"http://127.0.0.1:14100/readyz", "http://127.0.0.1:14101/readyz"}

func collectReadiness(ctx context.Context, client *http.Client, endpoint string) snapshot {
	if endpoint != "" {
		return probeReadiness(ctx, client, endpoint)
	}
	var answer snapshot
	for _, endpoint := range syncReadinessURLs {
		item := probeReadiness(ctx, client, endpoint)
		if item.Value == 0 {
			return item
		}
		if answer.Reason == "" || answer.Reason == "unreachable" {
			answer = item
		}
	}
	return answer
}
