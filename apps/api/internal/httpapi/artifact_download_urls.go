package httpapi

import "time"

const maximumArtifactDownloadURLLifetime = 5 * time.Minute

// artifactDownloadURLLifetime checks the lifetime a caller asks for. Recording, Transcript and chat file download URLs
// all use it, so one limit holds for every file a Tenant's server can fetch.
func artifactDownloadURLLifetime(seconds int) (time.Duration, error) {
	if seconds <= 0 || seconds > int(maximumArtifactDownloadURLLifetime/time.Second) {
		return 0, apiErrorInvalidURLExpiration
	}
	return time.Duration(seconds) * time.Second, nil
}
