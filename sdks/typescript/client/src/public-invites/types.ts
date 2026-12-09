import type { CapacityWait } from "../access/capacity-wait.js";
import type { AccessGrant } from "../access/grant.js";
import type {
  ApproveSpacePublicAdmissionRequestError,
  ArriveBySpacePublicInviteError,
  ArrivalInvalidHandleError,
  ArrivalUnavailableError,
  CreatePublicSpaceError,
  DenySpacePublicAdmissionRequestError,
  GetSpacePublicInviteArrivalError,
  LeaveSpacePublicInviteArrivalError,
  PublicSpaceArrival as GeneratedPublicSpaceArrival,
  PublicSpaceCreated as GeneratedPublicSpaceCreated,
  PreparePublicSpaceEntranceError,
  RefreshSpacePublicInviteAccessError,
  SpacePublicInviteUnavailableError,
} from "../generated/schemas.js";
export type ChalkPublicClientRuntime = "browser" | "react-native";
export type ChalkPublicClientOptions = {
  readonly baseUrl: string | URL;
  readonly credentials?: RequestCredentials;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly guestCredential?: string;
  readonly runtime?: ChalkPublicClientRuntime;
};
export type ChalkPublicIdempotencyOptions = {
  readonly idempotencyKey?: string;
};
/**
 * A call that starts a call waits while room for it starts, for up to about three minutes, and
 * `onCapacityWait` hears each wait so the page can say the call is getting ready.
 */
export type PublicCapacityWaitOptions = {
  readonly onCapacityWait?: (wait: CapacityWait) => void;
  /** Stops the request and any wait for room, for a caller that no longer wants the answer. */
  readonly signal?: AbortSignal;
};

export type LobbyParticipant = {
  readonly displayName: string;
  readonly identityKind: "user" | "agent" | "guest";
};
export type SpaceEntrancePreparation = {
  readonly prepared: boolean;
  readonly participants: readonly LobbyParticipant[];
};
export type CreatePublicSpaceInput = {
  readonly displayName: string;
};
export type ArriveBySpacePublicInviteInput = {
  readonly displayName: string;
  readonly spaceInviteToken: string;
};
export type PublicArrivalReference = {
  readonly arrivalHandle: string;
  readonly guestCredential?: string;
};
export type PublicArrivalOptions = ChalkPublicIdempotencyOptions &
  PublicCapacityWaitOptions & {
    readonly arrivalHandle?: string;
    readonly guestCredential?: string;
  };
export type PublicRefreshAccessInput = {
  readonly arrivalHandle?: string;
  readonly guestCredential?: string;
  readonly mediaProof: string;
  readonly replaceMediaConnection?: boolean;
  readonly signal?: AbortSignal;
};
export type PublicLeaveOptions = {
  readonly keepalive?: boolean;
};
export type PublicSpaceArrival = Omit<GeneratedPublicSpaceArrival, "access"> & {
  readonly access?: AccessGrant | null;
};
export type PublicSpaceCreated = Omit<GeneratedPublicSpaceCreated, "arrival"> & {
  readonly arrival: PublicSpaceArrival;
};
export type CreatePublicSpace = (input: CreatePublicSpaceInput, options?: ChalkPublicIdempotencyOptions & PublicCapacityWaitOptions) => Promise<PublicSpaceCreated>;
export type ArriveBySpacePublicInvite = (input: ArriveBySpacePublicInviteInput, options?: PublicArrivalOptions) => Promise<PublicSpaceArrival>;
export type GetSpacePublicInviteArrival = (reference: PublicArrivalReference | string) => Promise<PublicSpaceArrival>;
export type RefreshSpacePublicInviteAccess = (input: PublicRefreshAccessInput | string, options?: PublicArrivalOptions) => Promise<AccessGrant>;
export type LeaveSpacePublicInviteArrival = (reference: PublicArrivalReference | string, options?: PublicLeaveOptions) => Promise<void>;
export type ChalkPublicClient = {
  readonly prepareSpaceEntrance: (spaceInviteToken: string) => Promise<SpaceEntrancePreparation>;
  readonly arrive: ArriveBySpacePublicInvite;
  readonly arriveBySpacePublicInvite: ArriveBySpacePublicInvite;
  readonly create: CreatePublicSpace;
  readonly createPublicSpace: CreatePublicSpace;
  readonly getSpacePublicInviteArrival: GetSpacePublicInviteArrival;
  readonly leave: LeaveSpacePublicInviteArrival;
  readonly leaveSpacePublicInviteArrival: LeaveSpacePublicInviteArrival;
  readonly refresh: RefreshSpacePublicInviteAccess;
  readonly refreshSpacePublicInviteAccess: RefreshSpacePublicInviteAccess;
  readonly status: GetSpacePublicInviteArrival;
};
export type ChalkPublicInviteError =
  | PreparePublicSpaceEntranceError
  | ApproveSpacePublicAdmissionRequestError
  | ArriveBySpacePublicInviteError
  | DenySpacePublicAdmissionRequestError
  | CreatePublicSpaceError
  | GetSpacePublicInviteArrivalError
  | LeaveSpacePublicInviteArrivalError
  | RefreshSpacePublicInviteAccessError
  | ArrivalInvalidHandleError
  | ArrivalUnavailableError
  | SpacePublicInviteUnavailableError;
export type PublicSpaceArrivalAccess = PublicSpaceArrival["access"];
