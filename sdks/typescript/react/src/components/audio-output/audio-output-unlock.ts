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
    document.body.append(element);
    active = { context, element };
  }
  void active.context.resume().catch(() => undefined);
  void active.element.play().catch(() => undefined);
}
