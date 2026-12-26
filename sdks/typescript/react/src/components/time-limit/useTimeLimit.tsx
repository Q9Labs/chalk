import { callLimitMessage, type CallLimitWarning } from "@q9labsai/chalk-client";
import type { PopOutTimeLimit } from "../call-pop-out/CallPopOutWindow";
import { useCallCountdown } from "../space-view/useCallCountdown";
import type { Toast } from "../toast-stack/ToastStack";
import { TimeLimitCard, TimeLimitChip } from "./TimeLimitCard";

/** App-owned words and button for the end of a time-limited call. */
export interface CallTimeLimit {
  readonly message: string;
  /**
   * The bar's button. Set `addsTime` when it extends the call: only then does a closed bar leave a chip by the timer and
   * the pop-out window offer it, so a button that leaves the call, such as a sign-up link, stays on the bar alone.
   */
  readonly action?: { readonly label: string; readonly onClick: () => void; readonly addsTime?: boolean };
}

const FALLBACK_MESSAGE = "This call is reaching its time limit.";
/** The bar, the chip and the pop-out's time left cover the last five minutes. */
const ENDING_SECONDS = 300;

const secondsLeft = (seconds: number | null): number | null => (seconds !== null && seconds > 0 ? seconds : null);
const endingIn = (left: number | null): number | null => (left !== null && left <= ENDING_SECONDS ? left : null);
/** Only a button that adds time is kept after the bar closes; a sign-up link stays on the bar alone. */
const addingTime = (timeLimit: CallTimeLimit | undefined) => (timeLimit?.action?.addsTime ? timeLimit.action : undefined);

function noticeToasts(warning: { readonly id: string; readonly minutes: CallLimitWarning } | null, message: string, action: CallTimeLimit["action"]): Toast[] {
  return warning?.minutes === 10 ? [{ id: warning.id, type: "warning", duration: Infinity, message: `${callLimitMessage(warning.minutes)} ${message}`, action }] : [];
}

/**
 * Everything a call shows about its time limit. Ten minutes out is a notice. The last five minutes are a bar under the
 * header that stays until it is closed or time is added, and a host who closes it keeps a chip beside the timer, so closing
 * it is never a dead end. The last two warnings chime, so a host presenting from another tab hears the call is ending.
 */
export function useTimeLimit(deadline: string | null | undefined, timeLimit: CallTimeLimit | undefined, chime: () => void) {
  const { countdown, limitWarning, dismissLimitWarning } = useCallCountdown(deadline, (minutes) => {
    if (minutes !== 10) chime();
  });
  const left = secondsLeft(countdown.seconds);
  const ending = endingIn(left);
  const message = timeLimit?.message ?? FALLBACK_MESSAGE;
  const addTime = addingTime(timeLimit);
  const barShown = limitWarning !== null && limitWarning.minutes !== 10;
  const popOut: PopOutTimeLimit | undefined = ending !== null ? { seconds: ending, action: addTime } : undefined;
  return {
    seconds: countdown.seconds,
    dismiss: dismissLimitWarning,
    toasts: noticeToasts(limitWarning, message, timeLimit?.action),
    bar: barShown && left !== null ? <TimeLimitCard seconds={left} message={message} action={timeLimit?.action} onDismiss={dismissLimitWarning} /> : null,
    chip: !limitWarning && ending !== null && addTime ? <TimeLimitChip seconds={ending} action={addTime} /> : undefined,
    popOut,
  };
}
