package config

import "regexp"

// SourceRevisionEnv names the commit the API image was built from. The deployment controller sets it from the release manifest.
const SourceRevisionEnv = "CHALK_API_SOURCE_COMMIT"

var fullCommit = regexp.MustCompile(`^[0-9a-f]{40}$`)

// SourceRevision returns the configured commit, or nothing when it is unset or not a full commit.
func SourceRevision() string {
	if revision := envOrDefault(SourceRevisionEnv, ""); fullCommit.MatchString(revision) {
		return revision
	}
	return ""
}
