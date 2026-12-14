import { useCallback, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type RefObject } from "react";
import { ChalkButton, ChalkToggle } from "../../chalk-ui";
import { filesFrom, MAX_REPORT_IMAGES } from "./report-attachments";
import { useReportImages } from "./useReportImages";
import { ImageIcon, ImageTray, MicIcon, ReportChip, REPORT_MEDIA_CSS, TypeIcon, VoiceHero, VoiceNoteChip } from "./ReportMedia";
import { browserVoiceRecorderPlatform, createVoiceRecorder, type VoiceRecorder, type VoiceRecorderState } from "./voice-recorder";

export const REPORT_MAX_CHARACTERS = 1000;
/** The count appears once a description gets long enough for the limit to matter. */
const REPORT_COUNT_FROM = 800;
const IMAGE_TYPES = "image/png,image/jpeg,image/webp,image/gif";
const IDLE_VOICE: VoiceRecorderState = { status: "idle" };
const noSubscribe = () => () => undefined;
const idleVoice = () => IDLE_VOICE;

export type ReportMediaFiles = { readonly voiceNote?: File; readonly attachments?: readonly File[] };

export type ReportFormProps = {
  /** Receives the control the dialog focuses first: the record button, or the text box where voice is unavailable. */
  readonly focusRef: RefObject<HTMLElement | null>;
  readonly text: string;
  readonly onTextChange: (text: string) => void;
  readonly showDiagnostics: boolean;
  readonly includeDiagnostics: boolean;
  readonly onIncludeDiagnosticsChange: (include: boolean) => void;
  readonly busy: boolean;
  readonly error: string;
  readonly unavailableReason?: string;
  readonly onCancel: () => void;
  /** Starts sending; `collect` finishes any recording and image preparation and resolves with the files. */
  readonly onSend: (collect: () => Promise<ReportMediaFiles>) => void;
  /** True while the person's microphone is on in the call, so the recorder can say the call hears them too. */
  readonly microphoneLiveInCall: boolean;
  /** The call's chosen microphone, so the voice note records from the same device. */
  readonly microphoneId?: string | null;
  /** Replaces the browser recorder in tests; null hides voice notes. */
  readonly voiceRecorder?: VoiceRecorder | null;
};

/**
 * The report, voice first: one large record button, with typing and screenshots as quiet alternatives. Any one of a voice
 * note, a description or an image is enough to send. The form mounts with the open dialog, and unmounting releases the
 * microphone and every image preview, so nothing outlives the report.
 */
export function ReportForm(props: ReportFormProps) {
  const { busy, text } = props;
  const [voice] = useState(() => defaultRecorder(props.voiceRecorder));
  const voiceState = useSyncExternalStore(voice?.subscribe ?? noSubscribe, voice?.getState ?? idleVoice, voice?.getState ?? idleVoice);
  const images = useReportImages(busy);
  const [dragging, setDragging] = useState(0);
  // Typing is a choice, not the default: the text box opens on request, on a typed key, or at once where voice is unavailable.
  const [typing, setTyping] = useState(() => !voice || text.length > 0);
  const release = useCallback(
    (form: HTMLFormElement | null) => {
      if (!form) return;
      return () => {
        voice?.discard();
        images.releaseAll();
      };
    },
    [voice, images.releaseAll],
  );
  const recording = voiceState.status === "recording";
  const canSend = Boolean(text.trim()) || images.list.length > 0 || (voiceState.status !== "idle" && voiceState.status !== "failed");
  const filled = typing || images.list.length > 0 || voiceState.status === "recorded";
  // Each drag event stops at the form, so the call underneath never offers to present or share the file.
  const drag = (event: DragEvent, change: number) => {
    if (!event.dataTransfer.types.includes("Files")) return false;
    if (change >= 0) event.preventDefault();
    event.stopPropagation();
    if (change) setDragging((count) => Math.max(0, count + change));
    return true;
  };
  const startTyping = (first = "") => {
    setTyping(true);
    if (first) props.onTextChange(text + first);
  };
  return (
    <form
      ref={release}
      className="chalk-shell-report"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSend) return;
        props.onSend(async () => {
          const note = voice ? await voice.stop() : undefined;
          const attachments = await images.settled();
          return { ...(note ? { voiceNote: note.file } : {}), ...(attachments.length ? { attachments } : {}) };
        });
      }}
      onKeyDown={(event) => {
        if (!typing && !busy && startsTyping(event)) {
          event.preventDefault();
          startTyping(event.key);
        }
      }}
      onPaste={(event) => {
        const files = filesFrom(event.clipboardData);
        if (!files.length) return;
        event.preventDefault();
        images.add(files);
      }}
      onDragEnter={(event) => drag(event, busy ? 0 : 1)}
      onDragOver={(event) => drag(event, 0)}
      onDragLeave={(event) => drag(event, -1)}
      onDrop={(event) => {
        if (!drag(event, 0)) return;
        setDragging(0);
        images.add(filesFrom(event.dataTransfer));
      }}
    >
      <style href="chalk-report-media" precedence="default">
        {REPORT_MEDIA_CSS}
      </style>
      <div className="chalk-report-body" data-dragging={dragging > 0 ? "" : undefined} data-filled={filled ? "" : undefined}>
        <ReportVoice {...props} voice={voice} voiceState={voiceState} typing={typing} />
        {typing ? <ReportText {...props} recorded={voiceState.status === "recorded"} /> : null}
        {images.list.length ? <ImageTray images={images.list} disabled={busy} onRemove={images.remove} /> : null}
        {recording ? null : <ReportChips voice={voice} voiceState={voiceState} microphoneId={props.microphoneId} busy={busy} typing={typing} imageCount={images.list.length} onType={() => startTyping()} onFiles={images.add} />}
        {filled || recording || voiceState.status === "failed" ? null : <p className="chalk-report-hint">Or start typing, or paste a screenshot.</p>}
        <ReportNotes voiceState={voiceState} microphoneLiveInCall={props.microphoneLiveInCall} notice={images.notice} />
      </div>
      <ReportFooter {...props} canSend={canSend} recording={recording} />
    </form>
  );
}

/** A printable key pressed outside a field, so typing straight into the dialog opens the text box with that key. */
function startsTyping(event: KeyboardEvent): boolean {
  if (event.key.length !== 1 || event.key === " " || event.metaKey || event.ctrlKey || event.altKey) return false;
  return !(event.target instanceof HTMLElement && event.target.closest("input,textarea,select"));
}

function defaultRecorder(given: VoiceRecorder | null | undefined): VoiceRecorder | null {
  if (given !== undefined) return given;
  const platform = browserVoiceRecorderPlatform();
  return platform ? createVoiceRecorder(platform) : null;
}

/** The hero record button while nothing else is chosen or while recording, then the finished note in its place. */
function ReportVoice(props: ReportFormProps & { readonly voice: VoiceRecorder | null; readonly voiceState: VoiceRecorderState; readonly typing: boolean }) {
  const { voice, voiceState, busy } = props;
  if (!voice) return null;
  if (voiceState.status === "recorded") return <VoiceNoteChip note={voiceState.note} disabled={busy} onRemove={() => voice.discard()} />;
  const recording = voiceState.status === "recording" ? voiceState : undefined;
  if (props.typing && !recording) return null;
  return (
    <VoiceHero
      recording={recording}
      requesting={voiceState.status === "requesting"}
      disabled={busy}
      buttonRef={(element) => {
        if (!element) return;
        props.focusRef.current = element;
        // Recording started from the chip under the text box moves focus to Stop, which now holds the only way out.
        if (recording && element.ownerDocument.activeElement === element.ownerDocument.body) element.focus();
      }}
      onStart={() => void voice.start(props.microphoneId)}
      onStop={() => void voice.stop()}
    />
  );
}

function ReportText(props: ReportFormProps & { readonly recorded: boolean }) {
  const characters = Array.from(props.text).length;
  return (
    <div className="chalk-shell-report-field">
      <textarea
        ref={(element) => {
          if (!element) return;
          props.focusRef.current = element;
          if (element.ownerDocument.activeElement === element) return;
          element.focus();
          element.setSelectionRange(element.value.length, element.value.length);
        }}
        id="chalk-problem"
        rows={2}
        aria-label="What went wrong?"
        disabled={props.busy}
        value={props.text}
        onChange={(event) => props.onTextChange(Array.from(event.target.value).slice(0, REPORT_MAX_CHARACTERS).join(""))}
        placeholder={props.recorded ? "Anything to add?" : "What went wrong?"}
      />
      {characters >= REPORT_COUNT_FROM ? (
        <span className="chalk-shell-report-count" aria-hidden="true">
          {characters} / {REPORT_MAX_CHARACTERS}
        </span>
      ) : null}
    </div>
  );
}

function ReportChips({
  voice,
  voiceState,
  microphoneId,
  busy,
  typing,
  imageCount,
  onType,
  onFiles,
}: {
  readonly voice: VoiceRecorder | null;
  readonly voiceState: VoiceRecorderState;
  readonly microphoneId?: string | null;
  readonly busy: boolean;
  readonly typing: boolean;
  readonly imageCount: number;
  readonly onType: () => void;
  readonly onFiles: (files: readonly File[]) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const canRecord = voice && typing && (voiceState.status === "idle" || voiceState.status === "failed");
  return (
    <div className="chalk-report-chips">
      {typing ? null : <ReportChip icon={<TypeIcon size={16} />} label={voiceState.status === "recorded" ? "Add a note" : "Type instead"} disabled={busy} onClick={onType} />}
      {canRecord ? <ReportChip icon={<MicIcon size={16} />} label="Record voice note" disabled={busy} onClick={() => void voice.start(microphoneId)} /> : null}
      {imageCount < MAX_REPORT_IMAGES ? <ReportChip icon={<ImageIcon size={16} />} label={imageCount ? "Add another" : "Add screenshot"} disabled={busy} onClick={() => picker.current?.click()} /> : null}
      <input
        ref={picker}
        type="file"
        accept={IMAGE_TYPES}
        multiple
        hidden
        tabIndex={-1}
        aria-label="Choose screenshots"
        onChange={(event) => {
          onFiles([...(event.currentTarget.files ?? [])]);
          event.currentTarget.value = "";
        }}
      />
    </div>
  );
}

function ReportNotes({ voiceState, microphoneLiveInCall, notice }: { readonly voiceState: VoiceRecorderState; readonly microphoneLiveInCall: boolean; readonly notice: string }) {
  return (
    <>
      {voiceState.status === "recording" && microphoneLiveInCall ? (
        <p className="chalk-report-note" data-tone="warning">
          <MicIcon size={14} />
          Your mic is also on in the call, so people there can hear you.
        </p>
      ) : null}
      {voiceState.status === "failed" ? (
        <p className="chalk-report-note" role="alert">
          {voiceState.message}
        </p>
      ) : null}
      {notice ? (
        <p className="chalk-report-note" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}

function ReportFooter(props: ReportFormProps & { readonly canSend: boolean; readonly recording: boolean }) {
  const { busy } = props;
  return (
    <>
      {props.showDiagnostics ? (
        <div className="chalk-shell-report-check">
          <span id="chalk-report-diagnostics">
            Include diagnostics<small>Session, connection and devices</small>
          </span>
          <ChalkToggle aria-labelledby="chalk-report-diagnostics" disabled={busy} pressed={props.includeDiagnostics} onPressedChange={props.onIncludeDiagnosticsChange} />
        </div>
      ) : null}
      {props.error ? <p role="alert">{props.error}</p> : null}
      {props.unavailableReason ? <p role="alert">{props.unavailableReason}</p> : null}
      <div className="chalk-shell-report-actions">
        <ChalkButton onClick={props.onCancel} disabled={busy}>
          Cancel
        </ChalkButton>
        <ChalkButton type="submit" variant="solid" disabled={!props.canSend || busy || Boolean(props.unavailableReason)}>
          {busy ? "Sending…" : props.recording ? "Stop and send" : "Send report"}
        </ChalkButton>
      </div>
    </>
  );
}
