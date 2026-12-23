import { ChalkIconButton, ChalkTooltip } from "../chalk-ui";
import { ShellIcon } from "./ShellIcon";

/**
 * Record in the dock. Until the call is really being recorded the control says "Starting recording…" in full,
 * so nobody takes it for a running one. It takes no clicks while it starts or stops, and keeps keyboard focus.
 */
export function RecordControl({ recording = false, pending = false, onToggle }: { readonly recording?: boolean; readonly pending?: boolean; readonly onToggle?: () => void }) {
  const starting = pending && !recording;
  const idle = recording ? "Stop recording" : "Record";
  const label = starting ? "Starting recording…" : idle;
  return (
    <span className="chalk-shell-record chalk-shell-desktop" data-pending={pending || undefined}>
      <ChalkTooltip
        trigger={
          <ChalkIconButton size="lg" aria-label={label} aria-pressed={recording} aria-disabled={pending || undefined} onClick={pending ? undefined : onToggle}>
            <ShellIcon name="rec" />
            {starting ? <span>{label}</span> : null}
          </ChalkIconButton>
        }
      >
        {label}
      </ChalkTooltip>
    </span>
  );
}
