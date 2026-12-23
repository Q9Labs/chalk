import { ChalkIconButton, ChalkTooltip } from "../chalk-ui";
import { ShellIcon } from "./ShellIcon";

/**
 * Record in the dock. Leave is the dock's only solid red, so while recording only this control's glyph turns red.
 *
 * Until the call is really being recorded it says "Starting recording…", so nobody takes it for a running one. The
 * words need room beside Chat; in a call narrower than 800 px the tooltip says them. While it starts or stops the glyph
 * breathes, so a click never looks missed, and the control takes no clicks but keeps keyboard focus.
 */
export function RecordControl({ recording = false, pending = false, onToggle }: { readonly recording?: boolean; readonly pending?: boolean; readonly onToggle?: () => void }) {
  const starting = pending && !recording;
  const label = starting ? "Starting recording…" : recording ? "Stop recording" : "Record";
  return (
    <span className="chalk-shell-record chalk-shell-desktop" data-pending={pending || undefined}>
      <ChalkTooltip
        trigger={
          <ChalkIconButton size="lg" aria-label={label} aria-pressed={recording} aria-disabled={pending || undefined} onClick={pending ? undefined : onToggle}>
            <ShellIcon name="rec" />
            {starting && <span className="chalk-icon-button-words">{label}</span>}
          </ChalkIconButton>
        }
      >
        {label}
      </ChalkTooltip>
    </span>
  );
}
