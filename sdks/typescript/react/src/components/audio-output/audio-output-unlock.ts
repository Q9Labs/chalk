export type AudioOutputUnlock = {
  readonly release: () => void;
};

/** WebKit lets later MediaStream audio play while the document already plays audio; the gesture-started silence keeps that door open. */
export function unlockAudioOutput(): AudioOutputUnlock {
  if (typeof AudioContext === "undefined" || typeof Audio === "undefined" || !document.body) return { release: () => undefined };
  const context = new AudioContext();
  if (typeof context.createMediaStreamDestination !== "function" || typeof context.createOscillator !== "function" || typeof context.createGain !== "function") {
    void context.close().catch(() => undefined);
    return { release: () => undefined };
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
  void context.resume().catch(() => undefined);
  void element.play().catch(() => undefined);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      oscillator.stop();
      oscillator.disconnect();
      silence.disconnect();
      element.pause();
      element.srcObject = null;
      element.remove();
      void context.close().catch(() => undefined);
    },
  };
}
