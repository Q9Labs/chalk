import type { Toast } from "./ToastStack";

/** The one sticky playback notice; joining normally unlocks sound, so this appears only for a later browser refusal. */
export function blockedAudioPlaybackToasts(blocked: boolean, turnSoundOn: () => void): Toast[] {
  if (!blocked) return [];
  return [
    {
      id: "audio-playback-blocked",
      type: "warning",
      duration: Infinity,
      dismissible: false,
      message: "Sound is off",
      action: { label: "Turn sound on", onClick: turnSoundOn },
    },
  ];
}
