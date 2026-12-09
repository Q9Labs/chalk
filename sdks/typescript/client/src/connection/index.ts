import type { AccessSubject } from "../access/grant";
import type { ConnectionDiagnostic } from "./diagnostics";
import type { ConnectionAccessProvider, ConnectionDependencies, ConnectionMediaClient, ConnectionSyncClient } from "./dependencies";
import type { ConnectionConnectionPhase, ConnectionFailure, ConnectionState } from "./types";
/** Public lifecycle data contracts. Runtime ownership lives in ConnectionLifecycleService. */
export type ConnectionLifecycleSnapshot = {
  readonly state: ConnectionState;
  readonly subject: AccessSubject | null;
  readonly episode: {
    readonly id: string;
    readonly startedAt: string | null;
    readonly deadline: string | null;
  } | null;
  readonly connection: {
    readonly sync: ConnectionConnectionPhase;
    readonly syncHealth?: import("../sync/v1-health").SyncHealth;
    readonly media: ConnectionConnectionPhase;
    /** Sync is reconnecting after a server restart or drain while media still flows, so the call itself is fine. */
    readonly serverDrain?: boolean;
  };
  readonly failure: ConnectionFailure | null;
  readonly episodeEnded?: boolean;
  readonly episodeEndReason?: import("../sync/v1-types").V1ControlState["endReason"];
  readonly removedByHost?: boolean;
  readonly timedOut?: boolean;
  /** The join is waiting for room for the call to start; the state stays joining. */
  readonly capacityWait?: import("../access/capacity-wait").CapacityWait;
};
export type ConnectionPorts = {
  readonly sync: ConnectionSyncClient;
  readonly media: ConnectionMediaClient;
};
export type ConnectionOptions = {
  readonly access: ConnectionAccessProvider;
  readonly syncURL: string;
  readonly apiBaseURL: string;
  readonly syncStartupTimeoutMs?: number;
  readonly initialMicrophoneEnabled?: boolean;
  readonly initialCameraEnabled?: boolean;
  readonly accessRefreshWindowMs?: number;
  readonly recovery?: {
    /** Sync attempt cap. Recoverable media failures retry until budgetMs expires. */
    readonly maxAttempts?: number;
    /** Foreground recovery budget: Sync defaults to 125 seconds, past the 120-second seat lease; media to 60 seconds. */
    readonly budgetMs?: number;
    readonly backoffMs?: readonly number[];
  };
  readonly diagnostics?: {
    readonly limit?: number;
    readonly onEvent?: (event: ConnectionDiagnostic) => void;
  };
  readonly dependencies?: Partial<ConnectionDependencies>;
};
export { ConnectionLifecycleFailure } from "./lifecycle-failure";
export { ConnectionLifecycleService, makeConnectionLifecycleLayer, makeFakeConnectionLifecycleLayer } from "./lifecycle";
export type { ConnectionLifecycleCapability } from "./lifecycle";
