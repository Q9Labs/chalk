package recorderfleet

import "errors"

// ErrNodeRevoked is a worker whose binding is marked revoked. Unlike ErrNodeNotFound, which also covers a node
// still waiting for its bootstrap to activate, nothing makes a revoked worker valid again.
var ErrNodeRevoked = errors.New("recorder fleet node revoked")
