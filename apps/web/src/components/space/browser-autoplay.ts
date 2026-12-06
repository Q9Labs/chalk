/** Whether entry may start without another gesture, based on the browser's own autoplay evidence. */
export function browserAllowsAutomaticEntry(): boolean {
  const contextAllowed = audioContextAllowsAutomaticEntry();
  const policy = autoplayPolicy();
  return contextAllowed && (policy === undefined || policy === "allowed");
}

function audioContextAllowsAutomaticEntry(): boolean {
  const Context = globalThis.AudioContext;
  if (!Context) return false;
  try {
    const context = new Context();
    const allowed = context.state === "running";
    void context.close().catch(() => undefined);
    return allowed;
  } catch {
    return false;
  }
}

function autoplayPolicy(): string | undefined {
  if (!("getAutoplayPolicy" in globalThis.navigator)) return undefined;
  const probe = globalThis.navigator.getAutoplayPolicy;
  if (typeof probe !== "function") return undefined;
  try {
    const policy: unknown = probe.call(globalThis.navigator, "mediaelement");
    return typeof policy === "string" ? policy : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a returning entrance may resume or arrive without the lobby gesture. */
export function automaticEntryDecision(reloadMarker: boolean, automaticName: string, rememberedDevices: boolean): { readonly resume: boolean; readonly arrive: boolean } {
  const automaticEntry = Boolean(reloadMarker || (automaticName && rememberedDevices)) && browserAllowsAutomaticEntry();
  return { resume: automaticEntry && reloadMarker, arrive: automaticEntry && !reloadMarker };
}
