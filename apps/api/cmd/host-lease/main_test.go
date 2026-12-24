package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHostIdentityIsStableAndNeverTheMachineID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "machine-id")
	write := func(contents string) {
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	const machine = "0123456789abcdef0123456789abcdef"
	write(machine + "\n")
	first, err := hostIdentity(path)
	if err != nil {
		t.Fatal(err)
	}
	again, err := hostIdentity(path)
	if err != nil || again != first {
		t.Fatalf("second read = %q, %v, want %q", again, err, first)
	}
	if len(first) != 16 || first == machine[:16] {
		t.Fatalf("identity %q shows the machine ID", first)
	}
	write("fedcba9876543210fedcba9876543210\n")
	if other, err := hostIdentity(path); err != nil || other == first {
		t.Fatalf("another machine = %q, %v", other, err)
	}
	// Two hosts whose IDs are both missing would look like one host, so that must stop the start.
	write("")
	if identity, err := hostIdentity(path); err == nil {
		t.Fatalf("an empty machine ID gave %q", identity)
	}
}
