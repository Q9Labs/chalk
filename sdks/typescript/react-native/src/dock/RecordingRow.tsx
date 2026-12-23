import type { SpaceClient } from "@q9labsai/chalk-client";
import type { ReactNode } from "react";
import { useSpaceClient } from "../context/space-client-context";
import { useCan, useRecording } from "../hooks/space-hooks";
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
  const status = useRecording().current?.status;
  if (!canRecord) return null;
  // A recording that hasn't started yet can't be stopped, so the row only says what is happening.
  if (status === "starting") return <SheetRow disabled icon="rec" label={STARTING} onPress={onDone} testID="more.recording" />;
  const recording = status === "recording";
  const toggle = () => {
    onDone();
    if (recording) {
      client.recording
        .stop()
        .then(() => {
          toasts.show({ leading: <Icon color={colors.textMuted} name="rec" />, message: "Recording stopped" });
        })
        .catch(() => toasts.show({ kind: "error", dismissible: true, message: "Couldn't stop recording." }));
      return;
    }
    client.recording
      .start()
      .then(() => showWhileStarting(client, toasts, <Icon color={colors.textMuted} name="rec" />))
      .catch(() => toasts.show({ kind: "error", dismissible: true, message: "Couldn't start recording." }));
  };
  return <SheetRow icon="rec" label={recording ? "Stop recording" : "Start recording"} onPress={toggle} testID="more.recording" />;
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
