import type { SpaceClient } from "@q9labsai/chalk-client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { captionLanguages, clearOldCaptions, followCaptions, noCaptions, readCaptions, type CaptionLanguage } from "../../lib/live-captions";

/** Lets each viewer pick a caption language, or none, and shows who says what over the call. */
export function LiveCaptions({ apiBaseUrl, mediaProof, client }: { readonly apiBaseUrl: string; readonly mediaProof: () => string; readonly client: Pick<SpaceClient, "subscribe" | "getSnapshot"> }) {
  const [language, setLanguage] = useState<CaptionLanguage | "off">("off");
  const [captions, setCaptions] = useState(noCaptions);
  const { connection, participants, self } = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  const inCall = connection.status === "live" || connection.status === "reconnecting";
  useEffect(() => {
    if (language === "off" || !inCall) return;
    const ended = new AbortController();
    void followCaptions({ apiBaseUrl, language, mediaProof, signal: ended.signal, onUpdate: (update) => setCaptions((shown) => readCaptions(shown, update, Date.now())) });
    const clearing = setInterval(() => setCaptions((shown) => clearOldCaptions(shown, Date.now())), 1000);
    return () => {
      ended.abort();
      clearInterval(clearing);
      setCaptions(noCaptions);
    };
  }, [apiBaseUrl, inCall, language, mediaProof]);
  if (!inCall) return null;
  const nameOf = (participantId: string) => (participantId === self.participantId ? "You" : (participants.roster.find((participant) => participant.participantId === participantId)?.displayName ?? "Someone"));
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-28 z-10 sm:bottom-24 flex flex-col items-center gap-2 px-4">
      <div role="log" aria-label="Live captions" className="flex w-full max-w-3xl flex-col items-center gap-1">
        {captions.lines.map((line) => (
          <p key={`${line.participantId} ${line.id}`} dir={language === "ur" || language === "ar" ? "rtl" : undefined} className="max-w-full rounded-xl bg-black/80 px-4 py-2 text-white">
            <bdi className="text-sm font-semibold text-white/75">{nameOf(line.participantId)}</bdi>
            {/* A long phrase keeps its newest words in sight. */}
            <span className="flex max-h-20 flex-col justify-end overflow-hidden text-lg leading-snug">
              <span dir="auto">{line.text}</span>
            </span>
          </p>
        ))}
        {captions.unavailable && captions.lines.length === 0 ? <p className="rounded-xl bg-black/80 px-4 py-2 text-sm text-white">Captions aren’t available right now. The call isn’t affected.</p> : null}
      </div>
      <label className="pointer-events-auto flex h-11 max-sm:self-end items-center gap-2 rounded-full bg-black/80 px-4 text-sm text-white focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-white">
        Captions
        <select value={language} onChange={(event) => setLanguage(captionLanguages.find(({ code }) => code === event.target.value)?.code ?? "off")} className="h-full bg-transparent font-semibold outline-none [&>option]:text-black">
          <option value="off">Off</option>
          {captionLanguages.map(({ code, label }) => (
            <option key={code} value={code}>
              {label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
