import { Chalk, type ScreenAnnotationSetup, type SpaceLayout } from "@q9labsai/chalk-react";
import type { SpaceSnapshot } from "@q9labsai/chalk-client";
import { useEffect, useState } from "react";
import { readThemePreference, persistThemePreference } from "../lib/theme";
import { SELF_NAME, SPACE_NAME, createCallStateClient, galleryLimit, type BoardFixture, type CallStateClient } from "./fixtures";

export function Live({
  snapshot,
  layout,
  step: onReady,
  initialColorScheme,
  board,
  width,
  height,
  spaceName = SPACE_NAME,
  prepare,
  annotation,
}: {
  /** Runs once on the new client before the first render, for sessions the call reads while rendering. */
  readonly prepare?: (client: CallStateClient) => void;
  readonly annotation?: ScreenAnnotationSetup;
  readonly initialColorScheme?: "light" | "dark";
  readonly snapshot: SpaceSnapshot;
  readonly layout?: SpaceLayout;
  readonly step?: (client: CallStateClient) => void;
  readonly board?: BoardFixture;
  readonly width?: number;
  readonly height?: number;
  readonly spaceName?: string;
}) {
  const [client] = useState(() => {
    const created = createCallStateClient(snapshot, board);
    prepare?.(created);
    return created;
  });
  const [colorScheme, setColorScheme] = useState(() => initialColorScheme ?? readThemePreference(document.cookie));
  const [step] = useState(() => onReady);
  useEffect(() => {
    if (!step) return;
    const timer = setTimeout(() => step(client), 200);
    return () => clearTimeout(timer);
  }, [client, step]);
  return (
    <main className="h-dvh min-h-0 w-full overflow-hidden" style={width || height ? { width, height } : undefined}>
      <Chalk
        theme={{ colorScheme }}
        onColorSchemeChange={(next) => {
          setColorScheme(next);
          persistThemePreference(next);
        }}
        client={client}
        displayName={SELF_NAME}
        spaceName={spaceName}
        layout={layout}
        screenAnnotation={annotation}
        timeLimit={galleryLimit() === null ? undefined : new URLSearchParams(location.search).get("as") === "guest" ? { message: "The host can extend this call." } : { message: "Need more time?", action: { label: "Add 30 min", onClick: () => undefined, addsTime: true } }}
        onLeft={() => undefined}
        onHome={() => undefined}
      />
    </main>
  );
}

/** Recording that has just started: the call opens with the start still pending, then the recording confirms. With `waits` it stays pending. `automatic` gives it the version 5 id of a recording nobody started by hand. */
export function RecordingStarts({ snapshot, waits = false, automatic = false }: { readonly snapshot: SpaceSnapshot; readonly waits?: boolean; readonly automatic?: boolean }) {
  const recordingId = automatic ? "6f1c2f0e-3b7a-5c1d-9e42-0a1b2c3d4e5f" : "rec-1";
  const starting = { ...snapshot, recording: { ...snapshot.recording, current: { recordingId, status: "starting" as const, failureCode: null } } };
  return <Live snapshot={starting} step={waits ? undefined : (client) => client.updateSnapshot(() => snapshot)} />;
}
