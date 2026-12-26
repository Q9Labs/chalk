import type { SpaceClient, SpaceSnapshot } from "@q9labsai/chalk-client";
import type { ReactNode } from "react";
import { useSpaceClient } from "../context/space-client-context";
import { useCan, useParticipants, useRecording } from "../hooks/space-hooks";
import { Icon } from "../icons/Icon";
import { SheetRow } from "../primitives/SheetGroup";
import { useToasts } from "../primitives/toast/ToastStack";
import { useTheme } from "../theme/theme";

const STARTING = "Starting recording…";

/** Hosts start and stop recording. The header's Rec dot and everyone's "Recording started" notice wait until the call is really being recorded (K5). */
export function RecordingRow({ onDone }: { readonly onDone: () => void }): React.JSX.Element | null {
  const client = useSpaceClient();
  const toasts = useToasts();
  const { colors } = useTheme();
  const canRecord = useCan("manageRecording");
  const current = useRecording().current;
  const { roster } = useParticipants();
  if (!canRecord) return null;
  const busy = busyLabel(current, roster);
  if (busy) return <SheetRow disabled icon="rec" label={busy} onPress={onDone} testID="more.recording" />;
  const recording = current?.status === "recording";
  const toggle = () => {
    onDone();
    if (recording) {
      client.recording.stop().catch(() => toasts.show({ kind: "error", dismissible: true, message: "Couldn't stop recording." }));
      return;
    }
    client.recording
      .start()
      .then(() => showWhileStarting(client, toasts, <Icon color={colors.textMuted} name="rec" />))
      .catch(() => toasts.show({ kind: "error", dismissible: true, message: "Couldn't start recording." }));
  };
  return <SheetRow icon="rec" label={recording ? "Stop recording" : "Start recording"} onPress={toggle} testID="more.recording" />;
}

/**
 * What the row says while a tap can do nothing: a recording can't be stopped before it runs, or started again before it
 * has stopped. An automatic recording is "starting" from the moment the call opens, but runs only once somebody has
 * something on. Sync gives it a version 5 id (`automatic_recording.ex`); a host's own start has a version 4 id and never waits.
 */
function busyLabel(current: SpaceSnapshot["recording"]["current"], roster: SpaceSnapshot["participants"]["roster"]): string | undefined {
  if (current?.status === "stopping") return "Stopping recording…";
  if (current?.status !== "starting") return undefined;
  const mediaOn = roster.some(({ media }) => [media.microphone, media.camera, media.screenShare].includes("active"));
  return current.recordingId[14] === "5" && !mediaOn ? "Records once a mic is on" : STARTING;
}

/** The sheet closes on the tap, so this notice says the start was taken. It leaves once the recording runs or fails, because each has its own notice. */
function showWhileStarting(client: SpaceClient, toasts: ReturnType<typeof useToasts>, leading: ReactNode): void {
  const starting = () => client.getSnapshot().recording.current?.status === "starting";
  if (!starting()) return;
  const id = toasts.show({ leading, message: STARTING, testID: "toast.recording-starting" });
  const unsubscribe = client.subscribe(() => {
    if (starting()) return;
    unsubscribe();
    toasts.dismiss(id);
  });
}
