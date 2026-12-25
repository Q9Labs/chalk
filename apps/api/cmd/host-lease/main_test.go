package main

import (
	"strings"
	"testing"
)

// Two hosts without an identity would look like one host, and both would hold the lease.
func TestAHostWithoutABootIDDoesNotStart(t *testing.T) {
	t.Setenv("CHALK_HOST_BOOT_ID", "")
	if err := run(t.Context()); err == nil || !strings.Contains(err.Error(), "CHALK_HOST_BOOT_ID") {
		t.Fatalf("run without a boot ID = %v", err)
	}
}
