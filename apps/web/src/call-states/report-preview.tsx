import { useEffect, useState } from "react";
import type { ProblemReport } from "@q9labsai/chalk-react";
import { problemReportRequest } from "../lib/send-problem-report";

/**
 * The voice note asks for an audio-only capture. The fixture answers it with a tone whose loudness rises and falls
 * like speech, so the live meter and the finished waveform show real shapes on every machine. Captures that also ask
 * for video keep the call fixture's painted devices.
 */
export function installSpeechLikeMicrophone(): void {
  const media = navigator.mediaDevices;
  if (!media || (media as { speechLike?: boolean }).speechLike) return;
  const fallback = media.getUserMedia.bind(media);
  Object.assign(media, { speechLike: true });
  media.getUserMedia = async (constraints) => {
    if (!constraints?.audio || constraints.video) return fallback(constraints);
    const context = new AudioContext();
    await context.resume().catch(() => undefined);
    const voice = context.createOscillator();
    voice.type = "sawtooth";
    voice.frequency.value = 180;
    const gain = context.createGain();
    gain.gain.value = 0;
    const destination = context.createMediaStreamDestination();
    voice.connect(gain).connect(destination);
    voice.start();
    // Syllables: a seeded pattern of loud and quiet stretches, so screenshots repeat.
    let seed = 7;
    const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let at = 0; at < 120; at += 0.12) gain.gain.setValueAtTime(next() < 0.25 ? 0.004 : 0.01 + next() * 0.09, context.currentTime + at);
    const [track] = destination.stream.getAudioTracks();
    track?.addEventListener("ended", () => void context.close());
    const stop = track?.stop.bind(track);
    if (track && stop)
      track.stop = () => {
        stop();
        void context.close();
      };
    return destination.stream;
  };
}

/** What the call's web app would post for the last report, shown beside the call so the prototype can be checked without an API. */
export function ReportPreview({ report }: { readonly report: ProblemReport | undefined }) {
  const [parts, setParts] = useState<readonly string[]>([]);
  const [urls, setUrls] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!report) return;
    const request = problemReportRequest({ description: report.description, ...(report.diagnostics ? { diagnostics: report.diagnostics } : {}) }, report);
    const body = request.body;
    setParts(typeof body === "string" ? [`application/json · ${body.length} B`] : [...body.entries()].map(([name, value]) => (typeof value === "string" ? `${name}: ${value}` : `${name}: ${value instanceof File ? value.name : "blob"} · ${value.type} · ${formatSize(value.size)}`)));
    const made = (report.attachments ?? []).map((file) => URL.createObjectURL(file));
    setUrls(made);
    return () => made.forEach((url) => URL.revokeObjectURL(url));
  }, [report]);
  if (!report) return null;
  return (
    <aside aria-label="Submission preview" className="fixed top-4 left-4 z-[200] w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-white/15 bg-neutral-950/90 p-4 font-sans text-xs text-neutral-100 shadow-2xl">
      <h2 className="mb-2 text-sm font-semibold">Submission preview</h2>
      <p className="mb-2 text-neutral-300">{report.description ? `“${report.description}”` : "No description (voice or images only)"}</p>
      {report.voiceNote ? <audio controls src={URL.createObjectURL(report.voiceNote)} className="mb-2 h-8 w-full" /> : null}
      {urls.length ? (
        <div className="mb-2 flex gap-1.5">
          {urls.map((url) => (
            <img key={url} src={url} alt="" className="h-10 w-10 rounded object-cover" />
          ))}
        </div>
      ) : null}
      <ol className="grid gap-0.5 font-mono text-xs text-neutral-400">
        {parts.map((part) => (
          <li key={part}>{part}</li>
        ))}
      </ol>
    </aside>
  );
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
