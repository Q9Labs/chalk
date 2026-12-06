const probeSource =
  "data:audio/wav;base64,UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAAY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgDGPzoAxj86AMY/OgD";
const probeTimeoutMs = 1000;

/** Whether entry may start without another gesture, based on the browser's own answer to audible media playback. */
export async function browserAllowsAutomaticEntry(): Promise<boolean> {
  const policy = autoplayPolicy();
  if (policy !== undefined) return policy === "allowed";
  if (!globalThis.document) return true;
  const audio = globalThis.document.createElement("audio");
  audio.src = probeSource;
  audio.volume = 0.01;
  let attempt: unknown;
  try {
    attempt = audio.play();
  } catch (cause) {
    return !autoplayRefusal(cause);
  }
  if (!isPlaybackPromise(attempt)) return true;
  const playback = attempt.then(
    () => true,
    (cause: unknown) => !autoplayRefusal(cause),
  );
  let timeoutId: ReturnType<typeof globalThis.setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timeoutId = globalThis.setTimeout(() => resolve(false), probeTimeoutMs);
  });
  try {
    return await Promise.race([playback, timeout]);
  } finally {
    if (timeoutId !== undefined) globalThis.clearTimeout(timeoutId);
    audio.pause();
    audio.removeAttribute("src");
  }
}

function isPlaybackPromise(result: unknown): result is Promise<void> {
  return typeof result === "object" && result !== null && "then" in result && typeof result.then === "function";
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

function autoplayRefusal(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "name" in cause && cause.name === "NotAllowedError";
}
