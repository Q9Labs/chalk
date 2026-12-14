import { useRef, useState, type ReactNode } from "react";
import { ChalkIconButton } from "../../chalk-ui";
import { formatBytes, type ReportImage } from "./report-attachments";
import { formatClock, VOICE_NOTE_MAX_MS, type VoiceNote } from "./voice-recorder";

function Icon({ children, size = 18 }: { readonly children: ReactNode; readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const MicIcon = () => (
  <Icon>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </Icon>
);
export const ImageIcon = () => (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="m20.5 15.5-4.2-4.2a1.5 1.5 0 0 0-2.1 0L6 19.5" />
  </Icon>
);
const CloseIcon = ({ size = 14 }: { readonly size?: number }) => (
  <Icon size={size}>
    <path d="m7 7 10 10M7 17 17 7" />
  </Icon>
);

/** The live strip that replaces the tool row while a voice note records. */
export function RecordingStrip({ elapsedMs, levels, onStop }: { readonly elapsedMs: number; readonly levels: readonly number[]; readonly onStop: () => void }) {
  return (
    <div className="chalk-report-recording" role="group" aria-label="Recording a voice note">
      <span className="chalk-report-rec-dot" aria-hidden="true" />
      <span className="chalk-report-clock" role="timer" aria-live="off">
        {formatClock(elapsedMs)}
        <small> / {formatClock(VOICE_NOTE_MAX_MS)}</small>
      </span>
      <span className="chalk-report-wave" data-live="" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((levels.at(-1) ?? 0) * 100)}>
        {levels.map((level, index) => (
          <i key={index} style={{ transform: `scaleY(${Math.max(0.12, level)})` }} />
        ))}
      </span>
      <button type="button" className="chalk-report-stop" onClick={onStop}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <rect width="10" height="10" rx="2" fill="currentColor" />
        </svg>
        Stop
      </button>
    </div>
  );
}

/** A finished voice note: play, scrub along its waveform, and remove. */
export function VoiceNoteChip({ note, disabled, onRemove }: { readonly note: VoiceNote; readonly disabled: boolean; readonly onRemove: () => void }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const progress = note.durationMs ? Math.min(1, positionMs / note.durationMs) : 0;
  return (
    <div className="chalk-report-voice">
      <audio
        ref={audio}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setPositionMs(0);
        }}
        onTimeUpdate={(event) => setPositionMs(event.currentTarget.currentTime * 1000)}
      />
      <button type="button" className="chalk-report-play" aria-label={playing ? "Pause voice note" : "Play voice note"} onClick={() => togglePlayback(audio.current, note.url, () => setPlaying(false))}>
        {playing ? (
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <rect x="2.5" y="2" width="3" height="10" rx="1" fill="currentColor" />
            <rect x="8.5" y="2" width="3" height="10" rx="1" fill="currentColor" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M4 2.6v8.8a.8.8 0 0 0 1.2.7l7-4.4a.8.8 0 0 0 0-1.4l-7-4.4A.8.8 0 0 0 4 2.6Z" fill="currentColor" />
          </svg>
        )}
      </button>
      <span className="chalk-report-wave" style={{ "--chalk-report-progress": `${progress * 100}%` } as React.CSSProperties}>
        {note.peaks.map((peak, index) => (
          <i key={index} data-played={(index + 0.5) / note.peaks.length <= progress ? "" : undefined} style={{ transform: `scaleY(${Math.max(0.12, peak)})` }} />
        ))}
        <input
          type="range"
          aria-label="Voice note position"
          min={0}
          max={note.durationMs}
          step={100}
          value={positionMs}
          aria-valuetext={`${formatClock(positionMs)} of ${formatClock(note.durationMs)}`}
          onChange={(event) => {
            const next = Number(event.currentTarget.value);
            setPositionMs(next);
            if (!audio.current) return;
            // The note loads on first use, so a recording that is sent or discarded at once is never fetched after its URL is released.
            if (!audio.current.getAttribute("src")) audio.current.src = note.url;
            audio.current.currentTime = next / 1000;
          }}
        />
      </span>
      <span className="chalk-report-clock">{formatClock(playing || positionMs ? positionMs : note.durationMs)}</span>
      <ChalkIconButton size="sm" className="chalk-report-remove" aria-label="Remove voice note" disabled={disabled} onClick={onRemove}>
        <CloseIcon size={16} />
      </ChalkIconButton>
    </div>
  );
}

function togglePlayback(element: HTMLAudioElement | null, url: string, onFail: () => void) {
  if (!element) return;
  if (!element.paused) {
    element.pause();
    return;
  }
  if (!element.getAttribute("src")) element.src = url;
  void element.play().catch(onFail);
}

export function ImageTray({ images, disabled, onRemove }: { readonly images: readonly ReportImage[]; readonly disabled: boolean; readonly onRemove: (id: string) => void }) {
  return (
    <ul className="chalk-report-images" aria-label="Attached images">
      {images.map((image, index) => (
        <li key={image.id} title={`${image.file.name} · ${formatBytes(image.file.size)}`}>
          <img src={image.url} alt={`Attachment ${index + 1}: ${image.file.name}`} />
          <button type="button" aria-label={`Remove ${image.file.name}`} disabled={disabled} onClick={() => onRemove(image.id)}>
            <CloseIcon size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Lives in the dialog's lazy chunk, so the call's first load does not pay for it. */
export const REPORT_MEDIA_CSS = `
.chalk-shell-modal .chalk-shell-report-field {position:relative;min-height:0;gap:var(--space-2);padding-bottom:var(--space-1-5);}
.chalk-shell-report-field textarea {min-height:44px;}
.chalk-shell-report-field[data-dragging]::after {content:"Drop images to attach";position:absolute;inset:0;display:grid;place-items:center;border-radius:inherit;border:1.5px dashed var(--chalk-accent);background:color-mix(in oklab,var(--chalk-surface) 88%,var(--chalk-accent));color:var(--chalk-text);font-size:var(--type-body-sm);font-weight:500;pointer-events:none;}
.chalk-report-tools {display:flex;align-items:center;gap:var(--space-0-5);min-height:32px;margin:0 calc(-1 * var(--space-1-5)) 0 calc(-1 * var(--space-2));}
.chalk-report-tools .chalk-icon-button,[data-chalk] .chalk-shell-report .chalk-report-tools .chalk-icon-button:not([data-chalk-tone="danger"]) {width:32px;height:32px;background:transparent;color:var(--chalk-muted-text);box-shadow:none;}
.chalk-report-tools .chalk-icon-button:hover {background:var(--chalk-pressed);color:var(--chalk-text);}
.chalk-report-tools .chalk-shell-report-count {margin:0 0 0 auto;padding-inline-end:var(--space-1-5);font-variant-numeric:tabular-nums;}
.chalk-report-media {display:flex;flex-direction:column;gap:var(--space-2);}
.chalk-report-recording,.chalk-report-voice {display:flex;align-items:center;gap:var(--space-2);flex:1;min-width:0;height:36px;}
.chalk-report-recording {padding-inline-start:var(--space-2);}
.chalk-report-rec-dot {width:8px;height:8px;border-radius:50%;background:var(--chalk-danger);flex:none;animation:chalk-report-pulse 1.4s ease-in-out infinite;}
@keyframes chalk-report-pulse {50% {opacity:.35;}}
.chalk-report-clock {font-size:var(--type-caption);font-variant-numeric:tabular-nums;color:var(--chalk-text);flex:none;}
.chalk-report-clock small {color:var(--chalk-muted-text);font-size:inherit;}
.chalk-report-wave {position:relative;flex:1;min-width:0;height:24px;display:flex;align-items:center;gap:var(--space-0-5);}
.chalk-report-wave i {flex:1;min-width:2px;height:100%;border-radius:var(--corner-xs);background:var(--chalk-muted-text);opacity:.55;transform-origin:center;transition:transform .08s linear;}
.chalk-report-recording .chalk-report-wave i {background:var(--chalk-text);opacity:.8;}
.chalk-report-voice .chalk-report-wave i[data-played] {background:var(--chalk-accent);opacity:1;}
.chalk-report-wave input {position:absolute;inset:-6px 0;width:100%;height:calc(100% + 12px);margin:0;opacity:0;cursor:pointer;}
.chalk-report-wave:has(input:focus-visible) {outline:2px solid var(--chalk-accent);outline-offset:2px;border-radius:var(--corner-xs);}
.chalk-report-stop {display:inline-flex;align-items:center;gap:var(--space-1-5);height:32px;padding:0 var(--space-3);border-radius:var(--corner-pill);background:var(--chalk-text);color:var(--chalk-canvas);font-size:var(--type-body-sm);font-weight:600;flex:none;transition:transform var(--chalk-motion-press);}
.chalk-report-stop:active {transform:scale(.96);}
.chalk-report-play {width:32px;height:32px;flex:none;display:grid;place-items:center;border-radius:50%;background:var(--chalk-text);color:var(--chalk-canvas);transition:transform var(--chalk-motion-press);}
.chalk-report-play:active {transform:scale(.94);}
.chalk-report-play svg {translate:.5px 0;}
.chalk-report-voice {padding:var(--space-1) var(--space-1) var(--space-1) var(--space-1);height:auto;margin:0 calc(-1 * var(--space-1-5));border-radius:var(--corner-pill);background:var(--chalk-pressed);}
.chalk-report-voice .chalk-icon-button,[data-chalk] .chalk-shell-report .chalk-report-voice .chalk-icon-button:not([data-chalk-tone="danger"]) {width:32px;height:32px;background:transparent;color:var(--chalk-muted-text);box-shadow:none;}
.chalk-report-voice .chalk-icon-button:hover {color:var(--chalk-text);background:var(--chalk-hover);}
.chalk-report-images {display:flex;flex-wrap:wrap;gap:var(--space-2);margin:0;padding:0;list-style:none;}
.chalk-report-images li {position:relative;width:64px;height:64px;border-radius:var(--corner-lg);overflow:visible;}
.chalk-report-images img {display:block;width:100%;height:100%;object-fit:cover;border-radius:inherit;box-shadow:var(--elevation-hairline);background:var(--chalk-canvas);}
.chalk-report-images button {position:absolute;top:-8px;inset-inline-end:-8px;width:20px;height:20px;display:grid;place-items:center;border-radius:50%;background:var(--chalk-text);color:var(--chalk-canvas);border:2px solid var(--chalk-surface);box-sizing:content-box;}
.chalk-report-images button::after {content:"";position:absolute;inset:-11px;}
.chalk-report-note {display:flex;align-items:flex-start;gap:var(--space-1-5);margin:0 var(--space-2-5);color:var(--chalk-muted-text);font-size:var(--type-caption);line-height:1.45;}
.chalk-report-note[data-tone="warning"] {color:var(--chalk-text-soft);}
.chalk-report-note svg {flex:none;margin-top:1px;}
@media (prefers-reduced-motion: reduce) {
  .chalk-report-rec-dot {animation:none;}
  .chalk-report-wave i {transition:none;}
}
`;
