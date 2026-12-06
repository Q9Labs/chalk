import { useState } from "react";
import { browserAllowsAutomaticEntry } from "./browser-autoplay";
import { entranceAutoplayDecision } from "./entrance-autoplay";

/** The automatic entry this browser may use, or the lobby whose Join click unlocks sound. */
export function useAutoplayEntrance(reloadMarker: boolean, automaticName: string, rememberedDevices: boolean): "resume" | "arrive" | "lobby" {
  const [automaticEntry] = useState(() => Boolean(reloadMarker || (automaticName && rememberedDevices)) && browserAllowsAutomaticEntry());
  return entranceAutoplayDecision({ automaticEntry, reloadMarker, automaticName, rememberedDevices });
}
