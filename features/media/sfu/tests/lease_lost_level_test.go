package tests

import (
	"strings"
	"testing"
)

// A revoke is how Sync ends a source when a Participant leaves, so the node records it at INFO. On 7 Dec
// every ordinary departure wrote four WARN lines, one per source.
func TestARevokedSourceIsInfoNotAWarning(t *testing.T) {
	svc := startService(t, newAuthority(t, "chalk test CA"))
	episode := "episode-revoke-level"
	join(t, svc, scopeIn(episode, "alice", 1))
	svc.control(t, episode, grant("alice", 1))
	if result := svc.control(t, episode, revoke("alice", 2)).Results[0]; !result.Applied {
		t.Fatalf("revoke: %+v", result)
	}
	var lines []string
	for _, line := range strings.Split(svc.logs.String(), "\n") {
		if strings.Contains(line, "event=sfu.source.lease_lost") {
			lines = append(lines, line)
		}
	}
	if len(lines) != 1 || !strings.Contains(lines[0], "level=INFO") || !strings.Contains(lines[0], "cause=revoked") {
		t.Fatalf("want one INFO revoked line, got %q", lines)
	}
}
