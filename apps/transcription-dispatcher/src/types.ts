import type { ClaimResponse, CleanupAssignment, FinalizeClaimResponse } from "./assignment-types.js";
import type { ProviderPolicy, ProviderResult, TranscriptProviderSummary, TranscriptionProvider } from "./provider-types.js";

export interface JourneyContext {
  journeyId: string;
  traceparent?: string;
  tracestate?: string;
}

export interface ReleaseConfig {
  openRouterToken: string;
  environment: string;
  releaseId: string;
  controlApiAudience: string;
  controlApiBaseUrl: string;
  maxBatch: number;
  concurrency: number;
  timeoutReserveMs: number;
  privacyGateAccepted: boolean;
  provider: ProviderPolicy;
}

/** A claimed job attempt. The control plane fences every request that carries one. */
export interface Lease {
  jobId: string;
  attempt: number;
  leaseToken: string;
}

/** Journey context and cancellation that go with every control request. */
export interface ControlCall {
  context: JourneyContext;
  signal?: AbortSignal;
}

export interface CompletionInput extends Lease {
  checksumSha256: string;
  sizeBytes: number;
  contentType: "application/json";
  provider: ProviderResult["provider"];
  model: string;
  versionContract: string;
  executionIdentity?: string;
  providerRequestId?: string;
  language?: string;
  measuredAudioMs: number;
  providerObservedDurationMs?: number;
  billedAudioSeconds?: number;
  quality?: ProviderResult["quality"];
}

export interface FinalizeCompletionInput extends Lease {
  checksumSha256: string;
  sizeBytes: number;
  contentType: "application/json";
  provider: TranscriptProviderSummary;
  model: string;
  versionContract: string;
  languages: string[];
  executionIdentity?: string;
  providerRequestId?: string;
  quality?: ProviderResult["quality"];
}

export interface RetryInput extends Lease {
  errorCode: string;
  retryAt?: string;
  terminal?: boolean;
}

/** The dispatcher events the API relays to the log store (see relay.ts). */
export type RelayedEvent = "dispatcher_assignment_failed" | "provider_schema_invalid" | "provider_script_unconverted" | "finalize_failed";

export interface RelayInput {
  jobId: string;
  event: RelayedEvent;
  fields: Record<string, string | number | boolean>;
}

export interface ControlApi {
  claim(input: { limit: number } & ControlCall): Promise<ClaimResponse>;
  heartbeat(input: { assignment: Lease } & ControlCall): Promise<void>;
  retry(input: RetryInput & ControlCall): Promise<void>;
  complete(input: CompletionInput & ControlCall): Promise<void>;
  claimFinalize(input: { limit: number } & ControlCall): Promise<FinalizeClaimResponse>;
  completeFinalize(input: FinalizeCompletionInput & ControlCall): Promise<void>;
  retryFinalize(input: RetryInput & ControlCall): Promise<void>;
  claimCleanup(input: { limit: number } & ControlCall): Promise<{ assignments: CleanupAssignment[] }>;
  completeCleanup(input: { assignment: CleanupAssignment } & ControlCall): Promise<void>;
  retryCleanup(input: { assignment: CleanupAssignment; errorCode: string; terminal?: boolean } & ControlCall): Promise<void>;
  /** Best effort; optional so a fake control plane needs none. */
  relay?(input: RelayInput & ControlCall): Promise<void>;
}

export interface DispatcherContext {
  getRemainingTimeInMillis(): number;
}

export interface DispatcherEvent {
  source?: "wake" | "reconcile" | "finalize" | "cleanup" | "eventbridge.scheduler";
  journeyId?: string;
  traceparent?: string;
  tracestate?: string;
}

export interface DispatcherDependencies {
  config: ReleaseConfig;
  control: ControlApi;
  transcriber: TranscriptionProvider;
  fetch: typeof fetch;
  /** Measures a finished batch for the log; its outcome never touches the job (see speech-shadow.ts). */
  measureSpeech?: (audio: Uint8Array, maxSeconds: number, result: ProviderResult) => Promise<Record<string, string | number>>;
  /** Compares a cheaper model on a sample of finished batches, for the log only (see model-trial.ts). */
  tryCheaperModel?: (jobId: string, audio: Uint8Array, result: ProviderResult) => Promise<Record<string, string | number> | undefined>;
  logger?: DispatcherLogger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface DispatcherLogger {
  info(event: string, fields?: Record<string, string | number | boolean>): void;
  warn(event: string, fields?: Record<string, string | number | boolean>): void;
}
