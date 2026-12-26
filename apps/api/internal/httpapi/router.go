package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/q9labs/chalk/apps/api/internal/authentication"
	"github.com/q9labs/chalk/apps/api/internal/authorization"
	"github.com/q9labs/chalk/apps/api/internal/helperaccess"
	"github.com/q9labs/chalk/apps/api/internal/mediapublications"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

type ReadinessChecker interface {
	Check(ctx context.Context) error
}

type liveParticipantCounter interface {
	LiveParticipants(ctx context.Context) (int64, error)
}

type RecorderHealthChecker interface {
	CheckRecorderPool(ctx context.Context, role workeridentity.Role) error
}

type TenantAuthorizer interface {
	AuthorizeTenant(ctx context.Context, principal authentication.Principal, tenantID utilities.ID, permission authorization.TenantPermission) error
}

type CapabilityStatus struct {
	Recording        bool
	Transcription    bool
	WhiteboardFiles  bool
	ScreenAnnotation func(context.Context) bool
	Presenting       func(context.Context) bool
}

type Options struct {
	MCP                  http.Handler
	OAuth                MCPOAuthService
	RecorderWorkerLogger *slog.Logger
	Capabilities         CapabilityStatus
	CORS                 CORSOptions
	LocalSystemToken     string
	ServicePrincipals    []authentication.ServiceCredential
	DashboardServiceID   string

	Middleware []func(http.Handler) http.Handler
	Profiler   http.Handler
	RateLimit  RateLimitOptions
	Readiness  ReadinessChecker
	// RetirementBacklog reports the Chalk SFU retirement debt for /readyz. It never fails readiness:
	// a node that stays silent must not take the API out of service. It is nil without the Chalk SFU.
	RetirementBacklog func() (count int, oldest time.Duration, observed bool)
	// OperatorReadTokenSHA256 is the hash of the token that lets /readyz show private figures and a request name
	// the media node of the Episode it starts (operatorNode). Empty accepts no token.
	OperatorReadTokenSHA256 []byte
	// SourceRevision is the commit this API was built from. /readyz names it, so a deploy can tell what the live API
	// supports before it installs something newer beside it. Empty names none.
	SourceRevision             string
	RecorderHealth             RecorderHealthChecker
	RecorderWorker             RecorderWorkerService
	RecorderCapturePlans       RecorderCapturePlanService
	RecorderCaptureSignaling   RecorderCaptureSignalingService
	RecorderRecordingKeys      RecorderRecordingKeyService
	RecorderRecordingObjects   RecorderRecordingObjectService
	RecorderRecordingLifecycle RecorderRecordingLifecycleService
	RecorderRenderAuthority    RecorderRenderAuthorityService
	RecorderFleetController    RecorderFleetControllerService
	RecorderFleetWorker        RecorderFleetWorkerService
	RecorderFleetVerifier      RecorderFleetControllerVerifier
	RecorderFleetEnvironment   string
	RecorderWorkerVerifier     RecorderWorkerVerifier
	// RecorderWorkerTelemetry is the OTLP export the API offers recorder workers whose unit names none.
	RecorderWorkerTelemetry observability.WorkerExport

	APIKeys                APIKeyService
	APIKeyAuthentication   APIKeyAuthenticator
	MediaPlane             MediaPlaneResolver
	MediaPublications      mediapublications.Registry
	ParticipantMediaIssuer ParticipantMediaIssuer
	HelperAccess           *helperaccess.Service
	ParticipantMediaVerify ParticipantMediaVerifier
	// TelemetryVerify verifies the telemetry token; the telemetry route falls back to ParticipantMediaVerify.
	TelemetryVerify TelemetryVerifier
	// TelemetryLedger stores which seqs of each telemetry source the server has settled.
	TelemetryLedger        TelemetryLedger
	ParticipantMediaActive ActiveParticipantAuthorizer
	ParticipantSeats       ParticipantSeats
	ParticipantGeneration  ParticipantGenerationAuthorizer

	Memberships     MembershipService
	TenantHandovers TenantHandoverService

	RecordingDownloads    RecordingDownloadService
	RecordingExports      RecordingExportService
	RecordingCapturePool  RecordingCapturePoolService
	RecordingObjects      RecordingObjectService
	Recordings            RecordingService
	RecordingPreparations RecordingPreparationService
	RecordingEntrance     RecordingEntrancePreparer
	EntranceInvites       EntranceInviteResolver

	Spaces           SpaceService
	Episodes         EpisodeLifecycleService
	EpisodeTalkTime  EpisodeTalkTimeService
	EpisodeChat      EpisodeChatService
	ParticipantJoins ParticipantJoinService
	SyncTokenRefresh SyncTokenRefreshIssuer

	TenantAuthz            TenantAuthorizer
	Tenants                TenantService
	TranscriptArtifacts    TranscriptArtifactService
	TranscriptTextMetadata TranscriptTextMetadataService
	TranscriptWorker       TranscriptWorkerService
	WorkloadAuthorizer     WorkloadAuthorizer
	ChunkAuthority         ChunkAuthority
	ManifestAuthority      ManifestAuthority
	ResultAuthority        ResultAuthority
	CleanupWorker          CleanupWorkerService
	CleanupDeleteAuthority CleanupDeleteAuthority
	FinalizerWorker        TranscriptFinalizerWorkerService
	FinalizerAuthority     FinalizerAuthority

	Webhooks                       WebhookService
	ChatAttachments                ChatAttachmentService
	ChatParticipants               ChatParticipantVerifier
	Presenting                     PresentingService
	PresentingCapabilityAuthorizer PresentingCapabilityAuthorizer
	WhiteboardFiles                WhiteboardFileService
	WhiteboardParticipants         WhiteboardParticipantVerifier
	PublicInvites                  PublicInviteService
	ProblemReports                 ProblemReportService
	ScheduledEpisodes              ScheduledEpisodeService
}

func NewRouter(options Options) http.Handler {
	r := chi.NewRouter()
	if len(options.Middleware) > 0 {
		r.Use(options.Middleware...)
	}
	r.Use(admitDirectIngress(options.RateLimit))
	v1Groups := v1RouteGroups(options)
	cors := options.CORS
	cors.ChatParticipants = options.ChatParticipants
	cors.participantRoutes = corsParticipantRoutes(routeContracts(routeGroupEndpoints(v1Groups)))
	r.Use(allowCORS(cors, options.RateLimit))
	if options.LocalSystemToken != "" {
		r.Use(acceptLocalSystemToken(options.LocalSystemToken))
	}

	if len(options.ServicePrincipals) > 0 {
		r.Use(acceptServiceCredentials(options.ServicePrincipals))
	}
	r.Use(operatorNode(options.OperatorReadTokenSHA256))

	r.NotFound(func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "route.not_found", "Route not found")
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusMethodNotAllowed, "route.method_not_allowed", "Method not allowed")
	})

	mountWorkerRoutes(r, options)

	mountV1Routes(r, v1Groups, options.RateLimit)
	if options.MCP != nil {
		r.Handle("/mcp", options.MCP)
	}
	mountMCPOAuthProtocolRoutes(r, options.OAuth, options.RateLimit)
	r.Get("/healthz", handleHealth)
	r.Get("/healthz/recorder/capture", handleRecorderHealth(options.RecorderHealth, workeridentity.RoleCapture))
	r.Get("/healthz/recorder/render", handleRecorderHealth(options.RecorderHealth, workeridentity.RoleRender))
	r.Get("/readyz", handleReady(options.Readiness, options.Capabilities, options.RetirementBacklog, options.OperatorReadTokenSHA256, options.SourceRevision))
	if options.Profiler != nil {
		r.Mount("/debug", options.Profiler)
	}

	return r
}

func handleRecorderHealth(checker RecorderHealthChecker, role workeridentity.Role) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		if checker == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
			return
		}

		ctx, cancel := context.WithTimeout(request.Context(), time.Second)
		defer cancel()
		if err := checker.CheckRecorderPool(ctx, role); err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
			return
		}

		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	}
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{
		"status": "ok",
	})
}

func handleReady(checker ReadinessChecker, capabilities CapabilityStatus, backlog func() (int, time.Duration, bool), operatorReadTokenSHA256 []byte, sourceRevision string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if checker == nil {
			writeReadinessError(w, capabilities, "postgres")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()

		if err := checker.Check(ctx); err != nil {
			writeReadinessError(w, capabilities, "postgres")
			return
		}
		annotationEnabled := capabilities.ScreenAnnotation != nil && capabilities.ScreenAnnotation(ctx)
		presentingEnabled := capabilities.Presenting != nil && capabilities.Presenting(ctx)
		body := map[string]any{
			"status": "ok",
			"dependencies": map[string]string{
				"postgres": "ok",
			},
			"capabilities": capabilityReadiness(capabilities, annotationEnabled, presentingEnabled),
		}
		if sourceRevision != "" {
			body["revision"] = sourceRevision
		}
		if backlog != nil {
			if count, oldest, observed := backlog(); observed {
				body["sfu_retirement_debts"] = map[string]int64{"count": int64(count), "oldest_age_seconds": int64(oldest.Seconds())}
			}
		}
		addSyncConnection(ctx, checker, body)
		// A release waits for the live participant count to reach zero before it restarts production. The count is usage
		// data, so only a request with the operator read token sees it. Like the backlog, it never fails readiness: an
		// unreadable count is left out, so the reader sees "unknown" and never a made-up zero.
		if live, ok := checker.(liveParticipantCounter); ok && operatorReadAuthorized(r, operatorReadTokenSHA256) {
			if count, err := live.LiveParticipants(ctx); err != nil {
				slog.Warn("count live participants for readiness", "error", err)
			} else {
				body["live_participants"] = count
			}
		}
		writeJSON(w, http.StatusOK, body)
	}
}

func writeReadinessError(w http.ResponseWriter, capabilities CapabilityStatus, dependency string) {
	writeJSON(w, http.StatusServiceUnavailable, map[string]any{
		"error": map[string]string{
			"code":    "service_unavailable",
			"message": "Service is not ready",
		},
		"dependencies": map[string]string{
			dependency: "unavailable",
		},
		"capabilities": capabilityReadiness(capabilities, false, false),
	})
}

func capabilityReadiness(capabilities CapabilityStatus, annotationEnabled bool, presentingEnabled bool) map[string]string {
	return map[string]string{
		"recording":         enabledStatus(capabilities.Recording),
		"transcription":     enabledStatus(capabilities.Transcription),
		"whiteboard_files":  enabledStatus(capabilities.WhiteboardFiles),
		"screen_annotation": enabledStatus(annotationEnabled),
		"presenting":        enabledStatus(presentingEnabled),
	}
}

func enabledStatus(enabled bool) string {
	if enabled {
		return "enabled"
	}
	return "disabled"
}
