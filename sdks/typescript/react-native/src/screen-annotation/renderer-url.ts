import { useSyncExternalStore } from "react";
import { NativeModules, Platform } from "react-native";

interface ChalkAnnotationAssets {
  readonly annotationRendererURL?: () => Promise<string>;
}

export async function annotationRendererUrl(): Promise<string | null> {
  if (Platform.OS === "android") return "file:///android_asset/chalk-annotation/index.html";
  const module = NativeModules.ChalkWhiteboardAssets as ChalkAnnotationAssets | undefined;
  const url = await module?.annotationRendererURL?.();
  return url?.startsWith("file://") ? url : null;
}

let bundledUrl: string | null = null;

function loadBundledUrl(changed: () => void): () => void {
  let listening = true;
  void annotationRendererUrl()
    .then((url) => {
      bundledUrl = url;
      if (listening) changed();
    })
    // Without the bundled page there is no ink to show; the call goes on.
    .catch(() => undefined);
  return () => {
    listening = false;
  };
}

/** The ink page that ships in the app, null until it is known. */
export function useAnnotationRendererUrl(): string | null {
  return useSyncExternalStore(
    loadBundledUrl,
    () => bundledUrl,
    () => bundledUrl,
  );
}
