import type { MediaCommandAction, MediaCommandSource } from "../control-bar/command-failure";
import { mediaToggleTarget } from "../control-bar/media-toggle";
import type { Participant } from "../participant-grid/ParticipantGrid";
import type { SpaceHeaderPopOut } from "../space-header/space-header-contract";
import { useMedia, useRecording, useSpaceClient } from "../../bindings/hooks";
import { getParticipantAvatarRecipe } from "../../utils/colorGenerator";
import { useCallPopOut } from "./useCallPopOut";

export interface SpaceViewPopOutOptions {
  readonly live: boolean;
  readonly colorScheme: "dark" | "light";
  /** Phones get no pop-out: the browser there cannot float a page. */
  readonly phone: boolean;
  readonly tiles: readonly Participant[];
  readonly pinnedId: string | null;
  readonly generatedAvatars: boolean;
  readonly onLeave?: () => void;
  /** The call's command runner, so a refused device in the window reports like one refused in the dock. */
  readonly runCommand: (command: () => Promise<unknown>, source?: MediaCommandSource, action?: MediaCommandAction) => Promise<void>;
}

/** The call view's floating window: the header control and menu switch, and the window's content. */
export function useSpaceViewPopOut({ live, colorScheme, phone, tiles, pinnedId, generatedAvatars, onLeave, runCommand }: SpaceViewPopOutOptions): { readonly header: SpaceHeaderPopOut | undefined; readonly window: React.ReactNode } {
  const popOut = useCallPopOut({ live, colorScheme });
  const client = useSpaceClient();
  const { local } = useMedia();
  const recording = useRecording();
  const microphoneTarget = mediaToggleTarget(local.microphone.state, live);
  const cameraTarget = mediaToggleTarget(local.camera.state, live);
  return {
    header: popOut.supported && live && !phone ? { open: popOut.open, onToggle: popOut.toggle, onWarm: popOut.warm, auto: popOut.auto, onAutoChange: popOut.setAuto } : undefined,
    window: popOut.render({
      tiles,
      pinnedId,
      isRecording: recording.current?.status === "recording",
      microphone: { on: local.microphone.state === "enabled", onToggle: microphoneTarget === undefined ? undefined : () => void runCommand(() => client.media.setMicrophoneEnabled(microphoneTarget), "microphone", microphoneTarget ? "start" : "stop") },
      camera: { on: local.camera.state === "enabled", onToggle: cameraTarget === undefined ? undefined : () => void runCommand(() => client.media.setCameraEnabled(cameraTarget), "camera", cameraTarget ? "start" : "stop") },
      avatar: (name) => {
        const recipe = getParticipantAvatarRecipe(name);
        return { initials: recipe.initials, facehashColors: generatedAvatars ? recipe.facehashColors : undefined };
      },
      onLeave,
    }),
  };
}
