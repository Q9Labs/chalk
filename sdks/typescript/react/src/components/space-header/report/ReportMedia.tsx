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

export const MicIcon = ({ size = 18 }: { readonly size?: number }) => (
  <Icon size={size}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </Icon>
);
export const ImageIcon = ({ size = 18 }: { readonly size?: number }) => (
  <Icon size={size}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="m20.5 15.5-4.2-4.2a1.5 1.5 0 0 0-2.1 0L6 19.5" />
  </Icon>
);
export const TypeIcon = ({ size = 18 }: { readonly size?: number }) => (
  <Icon size={size}>
    <path d="M4 7V5h16v2M12 5v14M9 19h6" />
  </Icon>
);
const CloseIcon = ({ size = 14 }: { readonly size?: number }) => (
  <Icon size={size}>
    <path d="m7 7 10 10M7 17 17 7" />
  </Icon>
);

/**
 * The voice-first heart of the report: one large button that starts a recording and, in the same place, stops it.
 * Keeping it one element means keyboard focus stays on it from Record to Stop.
 */
export function VoiceHero({
  recording,
  requesting,
  disabled,
  buttonRef,
  onStart,
  onStop,
}: {
  readonly recording?: { readonly elapsedMs: number; readonly levels: readonly number[] };
  readonly requesting: boolean;
  readonly disabled: boolean;
  readonly buttonRef?: (element: HTMLButtonElement | null) => void;
  readonly onStart: () => void;
  readonly onStop: () => void;
}) {
  const level = recording?.levels.at(-1) ?? 0;
  return (
    <div className="chalk-report-hero" data-recording={recording ? "" : undefined} role={recording ? "group" : undefined} aria-label={recording ? "Recording a voice note" : undefined}>
      {recording ? (
        <span className="chalk-report-clock" role="timer" aria-live="off">
          <span className="chalk-report-rec-dot" aria-hidden="true" />
          {formatClock(recording.elapsedMs)}
          <small> / {formatClock(VOICE_NOTE_MAX_MS)}</small>
        </span>
      ) : null}
      {recording ? (
        <span className="chalk-report-wave" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}>
          {recording.levels.map((value, index) => (
            <i key={index} style={{ transform: `scaleY(${Math.max(0.08, value)})` }} />
          ))}
        </span>
      ) : null}
      <button
        ref={buttonRef}
        type="button"
        className="chalk-report-mic"
        style={{ "--chalk-report-level": level } as React.CSSProperties}
        aria-label={recording ? "Stop recording" : requesting ? "Waiting for microphone access" : "Record a voice note"}
        aria-busy={requesting}
        disabled={disabled || requesting}
        onClick={recording ? onStop : onStart}
      >
        {recording ? (
          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
            <rect x="3" y="3" width="14" height="14" rx="3" fill="currentColor" />
          </svg>
        ) : (
          <MicIcon size={28} />
        )}
      </button>
      {recording ? null : (
        <p className="chalk-report-hero-label" aria-hidden="true">
          {requesting ? "Allow microphone access to record" : "Tell us what went wrong"}
        </p>
      )}
    </div>
  );
}

/** A quiet secondary choice under the hero: type, add a screenshot, or record when typing came first. */
export function ReportChip({ icon, label, disabled, onClick }: { readonly icon: ReactNode; readonly label: string; readonly disabled?: boolean; readonly onClick: () => void }) {
  return (
    <button type="button" className="chalk-report-chip" disabled={disabled} onClick={onClick}>
      {icon}
      {label}
    </button>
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
.chalk-report-body {position:relative;display:flex;flex-direction:column;gap:var(--space-3);margin:0 var(--space-1-5);}
.chalk-report-body[data-dragging]::after {content:"Drop images to attach";position:absolute;inset:calc(-1 * var(--space-1-5));display:grid;place-items:center;border-radius:var(--corner-xl);border:1.5px dashed var(--chalk-accent);background:color-mix(in oklab,var(--chalk-surface) 90%,var(--chalk-accent));color:var(--chalk-text);font-size:var(--type-body-sm);font-weight:500;pointer-events:none;}
.chalk-report-hero {display:flex;flex-direction:column;align-items:center;gap:var(--space-3);padding:var(--space-4) 0 var(--space-1);text-align:center;}
.chalk-report-hero[data-recording] {padding-top:var(--space-2);}
.chalk-report-mic {position:relative;width:64px;height:64px;display:grid;place-items:center;border-radius:50%;background:var(--chalk-text);color:var(--chalk-canvas);transition:transform var(--chalk-motion-press),opacity .2s ease-out;}
.chalk-report-mic::before {content:"";position:absolute;inset:-8px;border-radius:50%;background:var(--chalk-hover);z-index:-1;transform:scale(.9);opacity:0;transition:transform .08s linear,opacity .2s ease-out;}
.chalk-report-hero[data-recording] .chalk-report-mic::before {opacity:1;background:color-mix(in oklab,var(--chalk-danger) 28%,transparent);transform:scale(calc(.92 + var(--chalk-report-level) * .38));}
.chalk-report-mic:active {transform:scale(.95);}
.chalk-report-mic:disabled {opacity:.5;}
.chalk-report-mic:focus-visible {outline:2px solid var(--chalk-accent);outline-offset:6px;}
.chalk-report-hero-label {margin:0;font-size:var(--type-body);font-weight:500;color:var(--chalk-text);}
.chalk-report-hero .chalk-report-wave {flex:none;width:100%;height:40px;}
.chalk-report-hero .chalk-report-clock {display:inline-flex;align-items:center;gap:var(--space-1-5);font-size:var(--type-body);}
.chalk-report-chips {display:flex;flex-wrap:wrap;justify-content:center;gap:var(--space-2);}
.chalk-report-body[data-filled] .chalk-report-chips {justify-content:flex-start;}
.chalk-report-chip {display:inline-flex;align-items:center;gap:var(--space-1-5);height:36px;padding:0 var(--space-3) 0 var(--space-2-5);border-radius:var(--corner-pill);background:var(--chalk-hover);color:var(--chalk-text);font-size:var(--type-body-sm);font-weight:500;transition:transform var(--chalk-motion-press),background-color var(--chalk-motion-press);}
.chalk-report-chip svg {color:var(--chalk-muted-text);}
.chalk-report-chip:active {transform:scale(.97);}
.chalk-report-chip:disabled {opacity:.45;}
@media (hover: hover) {.chalk-report-chip:hover:not(:disabled) {background:var(--chalk-pressed);}}
.chalk-report-hint {margin:calc(-1 * var(--space-1)) 0 0;text-align:center;font-size:var(--type-caption);color:var(--chalk-muted-text);}
@media not ((hover: hover) and (pointer: fine)) {.chalk-report-hint {display:none;}}
@media (pointer: coarse) {
  .chalk-report-mic {width:72px;height:72px;}
  .chalk-report-body .chalk-shell-report-field {font-size:var(--type-lead);}
  .chalk-report-chip {height:44px;padding:0 var(--space-4) 0 var(--space-3);}
}
.chalk-report-body .chalk-shell-report-field {margin:0;min-height:0;}
.chalk-report-body .chalk-shell-report-field textarea {min-height:44px;}
.chalk-report-body .chalk-shell-report-count {font-variant-numeric:tabular-nums;}
.chalk-report-rec-dot {width:8px;height:8px;border-radius:50%;background:var(--chalk-danger);flex:none;animation:chalk-report-pulse 1.4s ease-in-out infinite;}
@keyframes chalk-report-pulse {50% {opacity:.35;}}
.chalk-report-clock {font-size:var(--type-caption);font-variant-numeric:tabular-nums;color:var(--chalk-text);flex:none;}
.chalk-report-clock small {color:var(--chalk-muted-text);font-size:inherit;}
.chalk-report-wave {position:relative;flex:1;min-width:0;height:24px;display:flex;align-items:center;gap:var(--space-0-5);}
.chalk-report-wave i {flex:1;min-width:2px;height:100%;border-radius:var(--corner-xs);background:var(--chalk-muted-text);opacity:.55;transform-origin:center;transition:transform .08s linear;}
.chalk-report-hero .chalk-report-wave i {background:var(--chalk-text);opacity:.75;}
.chalk-report-voice .chalk-report-wave i[data-played] {background:var(--chalk-accent);opacity:1;}
.chalk-report-wave input {position:absolute;inset:-6px 0;width:100%;height:calc(100% + 12px);margin:0;opacity:0;cursor:pointer;}
.chalk-report-wave:has(input:focus-visible) {outline:2px solid var(--chalk-accent);outline-offset:2px;border-radius:var(--corner-xs);}
.chalk-report-voice {display:flex;align-items:center;gap:var(--space-2);min-width:0;padding:var(--space-1);border-radius:var(--corner-pill);background:var(--chalk-hover);}
.chalk-report-play {width:36px;height:36px;flex:none;display:grid;place-items:center;border-radius:50%;background:var(--chalk-text);color:var(--chalk-canvas);transition:transform var(--chalk-motion-press);}
.chalk-report-play:active {transform:scale(.94);}
.chalk-report-play svg {translate:.5px 0;}
.chalk-report-voice .chalk-icon-button,[data-chalk] .chalk-shell-report .chalk-report-voice .chalk-icon-button:not([data-chalk-tone="danger"]) {width:36px;height:36px;background:transparent;color:var(--chalk-muted-text);box-shadow:none;}
@media (hover: hover) {.chalk-report-voice .chalk-icon-button:hover {color:var(--chalk-text);background:var(--chalk-pressed);}}
.chalk-report-images {display:flex;flex-wrap:wrap;gap:var(--space-2);margin:var(--space-1) 0 0;padding:0;list-style:none;}
.chalk-report-images li {position:relative;width:72px;height:72px;border-radius:var(--corner-lg);overflow:visible;}
.chalk-report-images img {display:block;width:100%;height:100%;object-fit:cover;border-radius:inherit;box-shadow:var(--elevation-hairline);background:var(--chalk-canvas);}
.chalk-report-images button {position:absolute;top:-8px;inset-inline-end:-8px;width:20px;height:20px;display:grid;place-items:center;border-radius:50%;background:var(--chalk-text);color:var(--chalk-canvas);border:2px solid var(--chalk-surface);box-sizing:content-box;}
.chalk-report-images button::after {content:"";position:absolute;inset:-11px;}
.chalk-report-note {display:flex;align-items:flex-start;justify-content:center;gap:var(--space-1-5);margin:0;color:var(--chalk-muted-text);font-size:var(--type-caption);line-height:1.45;text-align:center;}
.chalk-report-note[data-tone="warning"] {color:var(--chalk-text-soft);}
.chalk-report-note svg {flex:none;margin-top:1px;}
@media (prefers-reduced-motion: reduce) {
  .chalk-report-rec-dot {animation:none;}
  .chalk-report-wave i,.chalk-report-mic::before {transition:none;}
}
`;
