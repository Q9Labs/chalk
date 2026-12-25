package recorderfleet

import "errors"

// ErrProcessReplaced refuses a recorder process after another one registered for the same worker. Restarting helps: the new
// process registers in its turn once the lock of the host is free.
var ErrProcessReplaced = errors.New("recorder process replaced")
