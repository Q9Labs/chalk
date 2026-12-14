import type { createReactNativeSyncLifecycle, ReactNativeAppState, SpaceSnapshot } from "@q9labsai/chalk-client";

type CallState = {
  getSnapshot(): { connection: Pick<SpaceSnapshot["connection"], "status"> };
  subscribe(listener: () => void): () => void;
};

/**
 * Keeps Sync (and the whiteboard socket) open while a backgrounded app is in a call. The app keeps running then: iOS through its
 * audio and VoIP background modes, Android through the call service, and the media connection stays up. Closing Sync anyway cost a
 * reconnect on every app switch, dropped the Focus report that the app went to the background, and let the presence lease, which
 * only Sync renews, lapse after about two minutes, so the server removed a person who was still listening. Outside a call the app
 * suspends Sync in the background, as before. Android pauses JavaScript timers in the background, so there the socket stays open but
 * sends no pings: a short app switch keeps it, and after about 100 s Sync closes it for missed heartbeats, as early as the old
 * close let the lease lapse.
 */
export function createNativeCallSyncLifecycle(appState: ReactNativeAppState, getClient: () => CallState): ReturnType<typeof createReactNativeSyncLifecycle> {
  return {
    subscribe(listener) {
      const client = getClient();
      let deviceState = appState.currentState;
      let lastEvent: "active" | "inactive" | undefined;
      const update = () => {
        const { status } = client.getSnapshot().connection;
        // The same span useAndroidCallService keeps the app alive for.
        const inCall = status === "live" || status === "reconnecting";
        const event = deviceState === "active" || inCall ? "active" : "inactive";
        if (lastEvent === event) return;
        lastEvent = event;
        listener(event);
      };
      const deviceSubscription = appState.addEventListener("change", (state) => {
        if (state === "inactive") return;
        deviceState = state;
        update();
      });
      const unsubscribe = client.subscribe(update);
      update();
      return () => {
        if (typeof deviceSubscription === "function") deviceSubscription();
        else deviceSubscription.remove();
        unsubscribe();
      };
    },
  };
}
