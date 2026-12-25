import { useEffect, useState } from "react";
import { callCountdown, type CallLimitWarning } from "@q9labsai/chalk-client";

/** The time-limit warning on show. It checks the clock every second but renders its caller, the whole call, only when a warning starts or ends. */
export function useCallLimitWarning(deadline: string | null | undefined) {
  const [limitWarning, setLimitWarning] = useState<{ id: string; minutes: CallLimitWarning } | null>(null);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [timer] Warn as the call-limit clock crosses a threshold; start over when the deadline changes, and preserve a dismissed warning between ticks.
  useEffect(() => {
    setLimitWarning(null);
    if (!deadline) return;
    let seconds: number | null | undefined;
    const tick = () => {
      const next = callCountdown(deadline, Date.now(), seconds);
      seconds = next.seconds;
      if (next.warning !== null) setLimitWarning({ id: `time-limit-${deadline}-${next.warning}`, minutes: next.warning });
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return { limitWarning, dismissLimitWarning: () => setLimitWarning(null) };
}

/** Seconds left before the deadline, or null without one. It renders its caller every second, so call it from the text that shows the time. */
export function useCallTimeLeft(deadline: string | null | undefined): number | null {
  const [now, setNow] = useState(Date.now);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [timer] Refresh the time left each second; clear the interval when the deadline changes.
  useEffect(() => {
    if (!deadline) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return callCountdown(deadline, now).seconds;
}
