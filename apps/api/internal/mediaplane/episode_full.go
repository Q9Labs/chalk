package mediaplane

import "errors"

// ErrEpisodeFull marks a join its node refused because the Episode already holds as many Participants as it admits.
// Room comes back only when somebody leaves, so the person is told the call is full instead of waiting for it.
var ErrEpisodeFull = errors.New("the Episode holds the most Participants it admits")
