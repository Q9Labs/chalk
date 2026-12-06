type ActiveOutput = {
  readonly context: AudioContext;
  readonly element: HTMLAudioElement;
};

let active: ActiveOutput | undefined;

/** WebKit lets later MediaStream audio play while the document already plays audio; the gesture-started silence keeps that door open. */
export function unlockAudioOutput(): void {
  if (typeof AudioContext === "undefined" || typeof Audio === "undefined" || !document.body) return;
  if (!active) {
    const context = new AudioContext();
    if (typeof context.createMediaStreamDestination !== "function" || typeof context.createOscillator !== "function" || typeof context.createGain !== "function") {
      void context.close().catch(() => undefined);
      return;
    }
    const destination = context.createMediaStreamDestination();
    const oscillator = context.createOscillator();
    const silence = context.createGain();
    silence.gain.value = 0;
    oscillator.connect(silence).connect(destination);
    oscillator.start();
    const element = new Audio();
    element.srcObject = destination.stream;
    element.muted = false;
    element.autoplay = true;
    element.style.position = "absolute";
    element.style.width = "0";
    element.style.height = "0";
    element.setAttribute("aria-hidden", "true");
    document.body.appendChild(element);
    active = { context, element };
  }
  try {
    void active.context.resume().catch(() => undefined);
    void active.element.play().catch(() => undefined);
  } catch {
    // Unlocking is best-effort; joining must not depend on a partial browser or test double.
  }
}
