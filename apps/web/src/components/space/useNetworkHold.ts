import { useEffect, useRef, type RefObject } from "react";
import { useOnline } from "../../lib/online";
import { isEntering, stoppedByNetwork, type Entrance } from "./entrance-machine";

/**
 * Whether a lost network holds up a visitor on their way in. An entrance that stopped for want of it starts again with
 * `restart` once it is back; one that still runs goes on by itself.
 */
export function useNetworkHold(entrance: Entrance, latest: RefObject<Entrance>, restart: () => void): boolean {
  const online = useOnline();
  const wasOffline = useRef(false);
  useEffect(() => {
    if (online && wasOffline.current && stoppedByNetwork(latest.current)) restart();
    wasOffline.current = !online;
  }, [latest, online, restart]);
  return !online && (isEntering(entrance) || stoppedByNetwork(entrance));
}
