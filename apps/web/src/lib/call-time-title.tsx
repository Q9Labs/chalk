import { callCountdown } from "@q9labsai/chalk-client";
import { useEffect, useRef, useState } from "react";

const SHOWN_FROM_SECONDS = 300;

/** "4:58 left · Chalk": the tab's title in the last five minutes, so a host working in another tab sees the call is ending. */
export function timeLeftTitle(seconds: number, title: string): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")} left · ${title}`;
}

/**
 * Puts the last five minutes of a call in the tab's title and gives the title back when time is added or the call ends.
 * It ticks on its own, so the call screen around it does not re-render every second.
 */
export function CallTimeTitle({ deadline }: { readonly deadline: string | null | undefined }): null {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!deadline) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  const { seconds } = callCountdown(deadline, now);
  const left = seconds !== null && seconds > 0 && seconds <= SHOWN_FROM_SECONDS ? seconds : null;
  const [title, setTitle] = useState<string | null>(null);
  const written = useRef<string | null>(null);
  const showing = left !== null;
  useEffect(() => {
    if (!showing) return;
    const original = document.title;
    setTitle(original);
    return () => {
      // A title the page set meanwhile, such as a new route's, is newer than the one saved here: leave it.
      if (document.title === written.current) document.title = original;
      written.current = null;
      setTitle(null);
    };
  }, [showing]);
  useEffect(() => {
    if (left === null || title === null) return;
    written.current = timeLeftTitle(left, title);
    document.title = written.current;
  }, [left, title]);
  return null;
}
