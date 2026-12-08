package observability

import (
	"regexp"

	"github.com/q9labs/chalk/apps/api/internal/obs"
)

// releaseSHA finds the commit in a build version: a bare hex commit, or the hex run between dashes that the
// managed image names carry (managed-episode-20261205T144747Z-1030545b-6c015d28 is commit 1030545b).
var releaseSHA = regexp.MustCompile(`(?:^|-)([0-9a-f]{7,40})(?:-|$)`)

// KernelConfig is the API process's envelope for the obs kernel. Without it every kernel record leaves with an
// empty module and env, which the registry refuses, so open mode counts a violation on each one.
func KernelConfig(environment, version string) obs.Config {
	config := obs.Config{Module: "api", Env: environment, Platform: "server"}
	if match := releaseSHA.FindStringSubmatch(version); match != nil {
		config.ReleaseSHA = match[1]
	}
	return config
}
