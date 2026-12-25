package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
	"github.com/q9labs/chalk/apps/api/internal/recorderfleetauthority"
	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

type RecorderFleetWorkerService interface {
	RecordWorkerObservation(context.Context, recorderfleetauthority.WorkerObservation) (recorderfleet.NodeObservation, error)
}

type recorderProcessService interface {
	RegisterCaptureProcess(context.Context, recordingpipeline.CaptureProcessInput) (recordingpipeline.CaptureProcess, error)
}

func recorderWorkerProcessHandler(service recorderProcessService) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		identity, ok := recorderWorkerRequestIdentity(w, request)
		if !ok {
			return
		}
		body, ok := decodeRecorderWorkerBody[recorderprotocol.ProcessRequest](w, request)
		if !ok {
			return
		}
		processID, err := utilities.ParseID(body.ProcessID)
		if err != nil || processID.IsZero() || body.ProcessNumber < 0 {
			writeError(w, http.StatusBadRequest, "request.invalid", "Invalid recorder process")
			return
		}
		process, err := recordingpipeline.CaptureProcess{}, recordingpipeline.ErrNoCaptureProcess
		if identity.Role == workeridentity.RoleCapture {
			process, err = service.RegisterCaptureProcess(request.Context(), recordingpipeline.CaptureProcessInput{
				WorkerID: identity.WorkerID, ProcessID: processID, Number: body.ProcessNumber,
			})
		}
		if errors.Is(err, recordingpipeline.ErrNoCaptureProcess) {
			writeError(w, http.StatusNotFound, recorderprotocol.CodeWorkerNotFound, "Worker keeps no process registration")
			return
		}
		if err != nil {
			writeRecorderWorkerError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, recorderprotocol.ProcessResponse{
			ProcessNumber: process.Number, Registered: process.Registered, EndedCaptures: process.EndedCaptures,
		})
	}
}
