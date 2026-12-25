package recorderworker

import (
	"flag"
	"fmt"
	"os"
	"testing"
)

// These tests record real-time calls, so they wait on the clock and use almost no processor time. Go's default runs one
// parallel test per processor, which makes them queue for a processor they do not need. An explicit -parallel still wins.
func TestMain(m *testing.M) {
	if err := flag.Set("test.parallel", "16"); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	os.Exit(m.Run())
}
