package recorderprotocol

// RouteProcess registers the recorder process of the worker beside a call's node, before that process claims anything.
const RouteProcess Route = "/process"

// ProcessHeader names the process on every request after it registered. It is a header because an API of an earlier
// release ignores it, where it would refuse a body field it does not know.
const ProcessHeader = "X-Chalk-Recorder-Process"

// CodeProcessReplaced answers a process whose worker now works through another one. It must store nothing more and end.
const CodeProcessReplaced = "worker.process_replaced"

// ProcessRequest asks for the number after ProcessNumber, the one the process read before. It is zero at first.
type ProcessRequest struct {
	ProcessID     string `json:"process_id"`
	ProcessNumber int64  `json:"process_number"`
}

// ProcessResponse holds the current number. When Registered is false the process read an outdated one and asks again.
type ProcessResponse struct {
	ProcessNumber int64 `json:"process_number"`
	Registered    bool  `json:"registered"`
	EndedCaptures int   `json:"ended_captures"`
}
