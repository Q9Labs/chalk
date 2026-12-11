/**
 * Canvas tracks must retain the camera's mute, enabled and ended semantics, including private previews. When the source
 * ends, `stop` runs and the output fires `ended` as a captured track would; `end` does the same on demand. `retarget` moves
 * the binding to a new source under the same output, as when the microphone is captured again mid-call.
 */
export function bindCameraEffectLifecycle(initial: MediaStreamTrack, output: MediaStreamTrack, stop: () => void): { readonly release: () => void; readonly retarget: (next: MediaStreamTrack) => void; readonly end: () => void } {
  let source = initial;
  const tracks = new Set<MediaStreamTrack>();
  const clones = new Map<MediaStreamTrack, () => void>();
  const prototype = typeof MediaStreamTrack === "undefined" ? undefined : MediaStreamTrack.prototype;
  const enabled = prototype ? Object.getOwnPropertyDescriptor(prototype, "enabled") : undefined;
  const muted = prototype ? Object.getOwnPropertyDescriptor(prototype, "muted") : undefined;
  const sync = () => {
    source.enabled = [...tracks].some((track) => track.enabled);
  };
  const decorate = (track: MediaStreamTrack) => {
    tracks.add(track);
    let fallback = track.enabled;
    const read = enabled?.get?.bind(track) ?? (() => fallback);
    const write =
      enabled?.set?.bind(track) ??
      ((value: boolean) => {
        fallback = value;
      });
    const initialMuted = track.muted;
    const readMuted = muted?.get?.bind(track) ?? (() => initialMuted);
    Object.defineProperty(track, "enabled", {
      configurable: true,
      get: read,
      set: (value: boolean) => {
        write(value);
        sync();
      },
    });
    Object.defineProperty(track, "muted", { configurable: true, get: () => source.muted || readMuted() });
    const clone = track.clone.bind(track);
    track.clone = () => {
      const copy = clone();
      copy.getSettings = output.getSettings;
      decorate(copy);
      const stop = copy.stop.bind(copy);
      clones.set(copy, stop);
      copy.stop = () => {
        stop();
        clones.delete(copy);
        tracks.delete(copy);
        sync();
      };
      sync();
      return copy;
    };
  };
  output.enabled = source.enabled;
  decorate(output);
  const end = () => {
    stop();
    output.dispatchEvent(new Event("ended"));
  };
  const forward = (event: Event) => {
    for (const track of tracks) track.dispatchEvent(new Event(event.type));
  };
  const listen = (track: MediaStreamTrack) => {
    track.addEventListener("mute", forward);
    track.addEventListener("unmute", forward);
    track.addEventListener("ended", end, { once: true });
  };
  const unlisten = (track: MediaStreamTrack) => {
    track.removeEventListener("mute", forward);
    track.removeEventListener("unmute", forward);
    track.removeEventListener("ended", end);
  };
  listen(source);
  return {
    release: () => {
      unlisten(source);
      for (const stop of clones.values()) stop();
      clones.clear();
      tracks.clear();
    },
    retarget: (next) => {
      unlisten(source);
      source = next;
      listen(next);
      sync();
    },
    end,
  };
}
