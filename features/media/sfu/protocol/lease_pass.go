package protocol

// LeasePassRequest says that the API read every standing grant and renewed the ones on this node.
// A source the pass did not renew is no longer authorized. A node that has heard one pass takes
// their absence for an API outage, not for a revoke.
type LeasePassRequest struct{}
