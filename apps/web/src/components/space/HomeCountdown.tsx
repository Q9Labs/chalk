import { useEffect, useRef, useState } from "react";

/** How long an ended call's screen stays before the page goes home by itself. */
const ENDED_CALL_HOME_SECONDS = 10;

/** Counts down on an ended call's screen, then goes home once, as pressing Home does. */
export function HomeCountdown({ onHome, seconds = ENDED_CALL_HOME_SECONDS }: { readonly onHome: () => void; readonly seconds?: number }) {
  const [left, setLeft] = useState(seconds);
  const goHome = useRef(onHome);
  goHome.current = onHome;
  useEffect(() => {
    const started = Date.now();
    let done = false;
    const tick = globalThis.setInterval(() => {
      const remaining = Math.max(0, seconds - Math.floor((Date.now() - started) / 1000));
      setLeft(remaining);
      if (remaining > 0 || done) return;
      done = true;
      globalThis.clearInterval(tick);
      goHome.current();
    }, 250);
    return () => globalThis.clearInterval(tick);
  }, [seconds]);
  return (
    <p role="status" data-part="home-countdown" className="absolute inset-x-6 bottom-6 text-center text-sm opacity-80">
      {left > 0 ? `Taking you to the home page in ${left} s` : "Taking you to the home page…"}
    </p>
  );
}
