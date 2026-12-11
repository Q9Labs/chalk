import { installFixture } from "../prod-proof/fixture.mjs";
import { installAgreementProbe } from "./agreement.mjs";
import { speech, wav } from "../../sdks/typescript/client/src/media/noise-suppression/signals.test.helpers.ts";

// Keep fake capture in the browser, while the real app owns joining and playback.
// The camera and microphone permission behaves like a browser's: it starts as "prompt" and becomes "granted" once capture succeeds,
// so the pre-join access sheet appears on a tablet or phone. A proof that is not about that step starts with permission: "granted"
// and joins with mic and camera off.
// Every new call is its own Space with Focus on, and the one-time Focus notice covers the stage until it is dismissed.
// Proof browsers act as returning people who have already seen it, so the notice never intercepts a proof's clicks.
// An opaque origin such as about:blank has no storage, and that page never shows the notice.
export function focusNoticeSeen() {
  try {
    localStorage.setItem("chalk.focus.notice.v1", "seen");
  } catch {}
}

// The web app's microphone is voice, not a tone: its noise suppression (GTCRN, on by default in Chromium) removes a steady sine as
// noise, which silenced the page's audio for every listener. The same seeded syllables the suppression's own proofs use pass it.
let voice;
const voiceWav = () => (voice ??= Buffer.from(wav(speech(2))).toString("base64"));

export function webMediaFixture(guest, { permission = "prompt", camera = { width: 1280, height: 720 }, encodings = "fixture" } = {}) {
  return `(() => {
    (${installAgreementProbe.toString()})();
    (${focusNoticeSeen.toString()})();
    if (!navigator.mediaDevices) return;
    // Entrance requests preview audio before a gesture. Resume every generated
    // context on the user's click, including one whose first resume is pending.
    const NativeAudioContext = window.AudioContext;
    window.AudioContext = class extends NativeAudioContext {
      constructor(...args) {
        super(...args);
        document.addEventListener("pointerdown", () => { this.resume().catch(() => {}); }, { once: true });
      }
    };
    navigator.mediaDevices.getUserMedia = async () => new MediaStream();
    navigator.mediaDevices.enumerateDevices = async () => [
      { deviceId: "proof-camera", groupId: "proof", kind: "videoinput", label: "Proof camera", toJSON() { return {}; } },
      { deviceId: "proof-microphone", groupId: "proof", kind: "audioinput", label: "Proof microphone", toJSON() { return {}; } }
    ];
    (${installFixture.toString()})({ speech: ${JSON.stringify(voiceWav())}, guest: ${guest}, voiceGain: 1, camera: ${JSON.stringify(camera)}, encodings: ${JSON.stringify(encodings)} });
    let permission = ${JSON.stringify(permission)};
    const watchers = [];
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await capture(constraints);
      if (permission !== "granted") {
        permission = "granted";
        for (const watcher of watchers) watcher.dispatchEvent(new Event("change"));
      }
      return stream;
    };
    const queryPermission = navigator.permissions?.query.bind(navigator.permissions);
    if (queryPermission) {
      navigator.permissions.query = async (descriptor) => {
        if (descriptor.name !== "camera" && descriptor.name !== "microphone") return queryPermission(descriptor);
        const status = new EventTarget();
        Object.defineProperty(status, "state", { get: () => permission });
        watchers.push(status);
        return status;
      };
    }
    try {
      if (permission === "granted" && localStorage.getItem("chalk.prejoin-devices") === null) localStorage.setItem("chalk.prejoin-devices", JSON.stringify({}));
    } catch {}
  })();`;
}

export async function incomingAudioLevel() {
  const reports = await Promise.all(window.proofConnections.map((connection) => connection.getStats()));
  const audio = reports.flatMap((report) => [...report.values()]).filter((row) => row.type === "inbound-rtp" && row.kind === "audio");
  return Math.max(0, ...audio.map((row) => row.audioLevel ?? 0));
}

// Chromium receives packets without a sink, but only decodes audio (and updates
// inbound audioLevel/energy) while the received track is being played.
export async function playIncomingAudio() {
  const tracks = window.proofClient
    .getSnapshot()
    .media.remote.filter((entry) => entry.track.kind === "audio")
    .map((entry) => entry.track);
  if (!tracks.length) throw new Error("SDK guest has no received audio track to play");
  const audio = document.createElement("audio");
  audio.srcObject = new MediaStream(tracks);
  document.body.append(audio);
  await audio.play();
}

export async function audioEvidence() {
  const reports = await Promise.all(window.proofConnections.map((connection) => connection.getStats()));
  return {
    contextState: window.proofAudio?.context.state ?? null,
    tracks: window.proofConnections
      .flatMap((connection) => connection.getSenders())
      .filter((sender) => sender.track?.kind === "audio")
      .map(({ track }) => ({ enabled: track.enabled, muted: track.muted, readyState: track.readyState })),
    stats: reports
      .flatMap((report) => [...report.values()])
      .filter((row) => row.kind === "audio" && ["media-source", "outbound-rtp", "inbound-rtp"].includes(row.type))
      .map((row) => Object.fromEntries(["type", "bytesSent", "packetsSent", "bytesReceived", "packetsReceived", "audioLevel", "totalAudioEnergy", "totalSamplesDuration"].map((field) => [field, row[field] ?? null]))),
  };
}

export function remoteVideoFrames() {
  const tile = document.querySelector('[aria-label="Video tile for Proof guest 1"]')?.closest('[data-part="stage-tile"]');
  const video = tile?.querySelector("video");
  return video && video.readyState >= 2 && video.videoWidth > 0 ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
}

export async function installAnnotationCaptureFixture(context, participant) {
  await context.addInitScript(webMediaFixture(participant, { permission: "granted" }));
  await context.addInitScript(() => {
    function captureSurface(options) {
      return options?.video?.displaySurface === "monitor" ? "monitor" : "window";
    }

    function setCaptureSettings(track, canvas, surface) {
      const settings = track.getSettings.bind(track);
      if (surface === "window") {
        const windowLabel = localStorage.getItem("fixture-opaque-window") === "1" ? "window:1:0:s" : "window:1:0";
        Object.defineProperty(track, "label", { value: windowLabel });
      }
      track.getSettings = () => ({ ...settings(), displaySurface: surface, width: canvas.width, height: canvas.height });
    }
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1280;
      canvas.height = 720;
      const paint = canvas.getContext("2d");
      if (!paint) throw new Error("Could not paint fake screen capture");
      const stream = canvas.captureStream(10);
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error("Fake screen capture did not produce a video track");
      setCaptureSettings(track, canvas, captureSurface(options));
      let frame = 0;
      const render = () => {
        if (track.readyState !== "live") return;
        paint.fillStyle = "#2b3e5e";
        paint.fillRect(0, 0, canvas.width, canvas.height);
        paint.fillStyle = "white";
        paint.font = "48px sans-serif";
        paint.fillText(`Shared window · ${frame++}`, 80, 110);
        setTimeout(render, 100);
      };
      render();
      return stream;
    };
  });
}
