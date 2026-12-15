import type { PreJoinDevices } from "../../pre-join/usePreJoinDevices";
import { cn } from "../../utils/cn";
import { Avatar } from "../atomic/Avatar";
import { MediaGlyph } from "../control-bar/ShellIcon";
import { useCallback, useRef, type ReactNode } from "react";

/** A glass circle on the preview: the same off style as the call's dock, with an amber badge when the device is missing. */
function PreviewButton({ label, on, missing, disabled, onClick, children }: { readonly label: string; readonly on: boolean; readonly missing: boolean; readonly disabled: boolean; readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      disabled={disabled || missing}
      onClick={onClick}
      className={cn("relative grid size-12 place-items-center rounded-full bg-[var(--chalk-popover)] text-[var(--chalk-text)] ring-1 ring-[var(--chalk-line)]", !on && !missing && "text-[var(--chalk-danger-text)]", missing && "text-[var(--chalk-muted-text)]")}
    >
      {children}
      {missing ? (
        <span aria-hidden="true" className="absolute right-0 top-0 grid size-4 place-items-center rounded-full bg-[var(--chalk-warning)] text-(length:--type-micro) font-bold text-[var(--chalk-accent-text)] ring-1 ring-[var(--chalk-line)]">
          !
        </span>
      ) : null}
    </button>
  );
}

/** The visitor's own picture, mirrored like the in-call self view, with the mic and camera buttons on top. */
export function PreviewTile({
  devices,
  displayName,
  locked,
  dimmed,
  onToggle,
  children,
}: {
  readonly devices: PreJoinDevices;
  readonly displayName: string;
  readonly locked: boolean;
  readonly dimmed: boolean;
  readonly onToggle: (device: "microphone" | "camera") => void;
  readonly children?: ReactNode;
}) {
  const { cameraTrack } = devices;
  // The ref callback attaches the preview track, and detaches it when the track changes or the tile unmounts. It remembers the
  // element itself, because React 18 calls it with null on detach and ignores a cleanup a ref returns.
  const attached = useRef<HTMLVideoElement | null>(null);
  const video = useCallback(
    (element: HTMLVideoElement | null) => {
      if (attached.current) attached.current.srcObject = null;
      attached.current = element;
      if (element) element.srcObject = cameraTrack ? new MediaStream([cameraTrack]) : null;
    },
    [cameraTrack],
  );
  const name = displayName.trim() || "You";
  return (
    <div className="relative h-[338px] overflow-hidden rounded-2xl bg-[var(--chalk-tile)] lg:w-[600px]">
      <video ref={video} autoPlay muted playsInline aria-hidden={!cameraTrack} className={cn("absolute inset-0 size-full object-cover", !cameraTrack && "hidden", dimmed && "opacity-35")} style={{ transform: devices.mirrored ? "scaleX(-1)" : undefined }} />
      {cameraTrack ? null : <Avatar name={name} size="2xl" className={cn("absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2", dimmed && "opacity-35")} style={{ width: 112, height: 112 }} />}
      <span className="absolute bottom-3 left-3 max-w-[40%] truncate rounded-lg bg-[var(--chalk-popover)] px-2.5 py-1 text-(length:--type-caption) font-medium">{name}</span>
      <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-2">
        <PreviewButton label={devices.microphoneOn ? "Turn off microphone" : "Turn on microphone"} on={devices.microphoneOn} missing={devices.microphoneMissing} disabled={locked} onClick={() => onToggle("microphone")}>
          <MediaGlyph kind="mic" slashed={!devices.microphoneOn} busy={false} />
        </PreviewButton>
        <PreviewButton label={devices.cameraOn ? "Turn off camera" : "Turn on camera"} on={devices.cameraOn} missing={devices.cameraMissing} disabled={locked} onClick={() => onToggle("camera")}>
          <MediaGlyph kind="cam" slashed={!devices.cameraOn} busy={false} />
        </PreviewButton>
      </div>
      {children}
    </div>
  );
}
