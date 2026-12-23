package config

import (
	"fmt"
	"os"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// LiveCaptionsSpaces lists the Spaces in the live captions prototype by ID, separated by commas.
const LiveCaptionsSpaces = "CHALK_LIVE_CAPTIONS_SPACES"

// loadLiveCaptionsSpaces reads whole Space IDs only. There is no value that means every Space, so a wrong
// setting stops the API from starting and never turns captions on for somebody else's class.
func loadLiveCaptionsSpaces() ([]utilities.ID, error) {
	value := strings.TrimSpace(os.Getenv(LiveCaptionsSpaces))
	if value == "" {
		return nil, nil
	}
	var spaceIDs []utilities.ID
	for entry := range strings.SplitSeq(value, ",") {
		id, err := utilities.ParseID(strings.TrimSpace(entry))
		if err != nil {
			return nil, fmt.Errorf("%s must list Space IDs separated by commas", LiveCaptionsSpaces)
		}
		spaceIDs = append(spaceIDs, id)
	}
	return spaceIDs, nil
}
