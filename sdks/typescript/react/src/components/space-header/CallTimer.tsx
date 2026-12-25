import type React from "react";
import { useConnection } from "../../bindings/hooks";
import { useEpisodeDuration } from "../../internal/useEpisodeDuration";
import { useCallTimeLeft } from "../space-view/useCallCountdown";
import { formatDuration, type SpaceHeaderProps } from "./space-header-contract";

/** The call's elapsed time, or the time left in its last ten minutes. */
export function CallTimer({ duration = 0, timeLeft }: Pick<SpaceHeaderProps, "duration" | "timeLeft">): React.JSX.Element {
  const remaining = timeLeft != null && timeLeft <= 600 ? timeLeft : null;
  return (
    <span data-part="call-timer" className="chalk-call-timer" style={remaining === null ? undefined : { color: remaining <= 60 ? "var(--chalk-danger-text)" : "var(--chalk-warning)" }}>
      {remaining === null ? formatDuration(duration) : `${formatDuration(remaining)} left`}
    </span>
  );
}

/** The timer of a live call. It ticks here, so a passing second renders this text and nothing else in the call. */
export function LiveCallTimer(): React.JSX.Element {
  const duration = useEpisodeDuration();
  const timeLeft = useCallTimeLeft(useConnection().episode?.deadline);
  return <CallTimer duration={duration} timeLeft={timeLeft} />;
}
