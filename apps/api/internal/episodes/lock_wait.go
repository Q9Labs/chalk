package episodes

import "errors"

// ErrLockWait means another transaction held a row of the call for longer than this one may wait. Nothing was written,
// so the same request can be sent again a moment later.
var ErrLockWait = errors.New("waited too long for another change to the episode")
