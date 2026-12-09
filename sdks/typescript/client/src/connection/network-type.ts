import type { TransportDiagnostic } from "../transport-diagnostics";

type NetworkType = NonNullable<TransportDiagnostic["network_type"]>;
type EffectiveType = NonNullable<TransportDiagnostic["effective_type"]>;

const NETWORK_TYPES: ReadonlySet<unknown> = new Set<NetworkType>(["bluetooth", "cellular", "ethernet", "none", "other", "unknown", "wifi", "wimax"]);
const EFFECTIVE_TYPES: ReadonlySet<unknown> = new Set<EffectiveType>(["slow-2g", "2g", "3g", "4g"]);
const isNetworkType = (value: unknown): value is NetworkType => NETWORK_TYPES.has(value);

/** The connection type the browser reports through the Network Information API, or nothing where the platform does not offer it. It is never inferred. */
export function reportedNetworkType(): NetworkType | undefined {
  if (typeof navigator !== "object" || navigator === null || !("connection" in navigator)) return undefined;
  const { connection } = navigator;
  if (typeof connection !== "object" || connection === null || !("type" in connection)) return undefined;
  const { type } = connection;
  return isNetworkType(type) ? type : undefined;
}

/** What the browser says about the network when a Sync dial fails: whether it thinks it is online, and the connection type and
 * effective type from the Network Information API. A browser without that API (Firefox, Safari) or one that leaves a field out
 * reports `absent`, so a reader can tell "not exposed" from "not recorded". */
export function reportedNetworkContext(): Pick<TransportDiagnostic, "online" | "network_type" | "effective_type"> {
  const online = typeof navigator === "object" && navigator !== null && typeof navigator.onLine === "boolean" ? navigator.onLine : undefined;
  const connection: unknown = typeof navigator === "object" && navigator !== null && "connection" in navigator ? navigator.connection : undefined;
  const effective = typeof connection === "object" && connection !== null && "effectiveType" in connection ? connection.effectiveType : undefined;
  return {
    ...(online === undefined ? {} : { online }),
    network_type: reportedNetworkType() ?? "absent",
    effective_type: EFFECTIVE_TYPES.has(effective) ? (effective as EffectiveType) : "absent",
  };
}
