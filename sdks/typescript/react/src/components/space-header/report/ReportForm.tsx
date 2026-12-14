import { useCallback, useRef, useState, useSyncExternalStore, type DragEvent, type RefObject } from "react";
import { ChalkButton, ChalkIconButton, ChalkToggle } from "../../chalk-ui";
import { admitImages, filesFrom, MAX_REPORT_IMAGES, prepareReportImage, type ReportImage } from "./report-attachments";
import { ImageIcon, ImageTray, MicIcon, RecordingStrip, REPORT_MEDIA_CSS, VoiceNoteChip } from "./ReportMedia";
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
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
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
 * The report form: a description plus an optional voice note and up to four images, any one of which is enough to send.
 * It mounts with the open dialog, and unmounting releases the microphone and every image preview, so nothing outlives the report.
 */
export function ReportForm(props: ReportFormProps) {
  const { busy, text } = props;
  const [voice] = useState(() => defaultRecorder(props.voiceRecorder));
  const voiceState = useSyncExternalStore(voice?.subscribe ?? noSubscribe, voice?.getState ?? idleVoice, voice?.getState ?? idleVoice);
  const images = useReportImages(busy);
  const [dragging, setDragging] = useState(0);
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
  const canSend = Boolean(text.trim()) || images.list.length > 0 || (voiceState.status !== "idle" && voiceState.status !== "failed");
  // Each drag event stops at the form, so the call underneath never offers to present or share the file.
  const drag = (event: DragEvent, change: number) => {
    if (!event.dataTransfer.types.includes("Files")) return false;
    if (change >= 0) event.preventDefault();
    event.stopPropagation();
    if (change) setDragging((count) => Math.max(0, count + change));
    return true;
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
      <div className="chalk-shell-report-field" data-dragging={dragging > 0 ? "" : undefined}>
        <textarea
          ref={props.inputRef}
          id="chalk-problem"
          rows={2}
          aria-label="What went wrong?"
          disabled={busy}
          value={text}
          onChange={(event) => props.onTextChange(Array.from(event.target.value).slice(0, REPORT_MAX_CHARACTERS).join(""))}
          placeholder="What went wrong? Type, talk, or paste a screenshot."
        />
        <ReportAttached voiceState={voiceState} images={images.list} busy={busy} onRemoveVoice={() => voice?.discard()} onRemoveImage={images.remove} />
        <ReportTools voice={voice} voiceState={voiceState} microphoneId={props.microphoneId} busy={busy} imageCount={images.list.length} characters={Array.from(text).length} onFiles={images.add} />
      </div>
      <ReportNotes voiceState={voiceState} microphoneLiveInCall={props.microphoneLiveInCall} notice={images.notice} />
      <ReportFooter {...props} canSend={canSend} recording={voiceState.status === "recording"} />
    </form>
  );
}

function defaultRecorder(given: VoiceRecorder | null | undefined): VoiceRecorder | null {
  if (given !== undefined) return given;
  const platform = browserVoiceRecorderPlatform();
  return platform ? createVoiceRecorder(platform) : null;
}

function ReportAttached({ voiceState, images, busy, onRemoveVoice, onRemoveImage }: { readonly voiceState: VoiceRecorderState; readonly images: readonly ReportImage[]; readonly busy: boolean; readonly onRemoveVoice: () => void; readonly onRemoveImage: (id: string) => void }) {
  if (voiceState.status !== "recorded" && !images.length) return null;
  return (
    <div className="chalk-report-media">
      {voiceState.status === "recorded" ? <VoiceNoteChip note={voiceState.note} disabled={busy} onRemove={onRemoveVoice} /> : null}
      {images.length ? <ImageTray images={images} disabled={busy} onRemove={onRemoveImage} /> : null}
    </div>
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

function ReportTools({
  voice,
  voiceState,
  microphoneId,
  busy,
  imageCount,
  characters,
  onFiles,
}: {
  readonly voice: VoiceRecorder | null;
  readonly voiceState: VoiceRecorderState;
  readonly microphoneId?: string | null;
  readonly busy: boolean;
  readonly imageCount: number;
  readonly characters: number;
  readonly onFiles: (files: readonly File[]) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  if (voiceState.status === "recording") {
    return (
      <div className="chalk-report-tools">
        <RecordingStrip elapsedMs={voiceState.elapsedMs} levels={voiceState.levels} onStop={() => void voice?.stop()} />
      </div>
    );
  }
  const requesting = voiceState.status === "requesting";
  return (
    <div className="chalk-report-tools">
      {voice && voiceState.status !== "recorded" ? (
        <ChalkIconButton size="sm" aria-label={requesting ? "Waiting for microphone access" : "Record a voice note"} title="Record a voice note" aria-busy={requesting} disabled={busy || requesting} onClick={() => void voice.start(microphoneId)}>
          <MicIcon />
        </ChalkIconButton>
      ) : null}
      <ChalkIconButton size="sm" aria-label="Attach images" title={`Attach up to ${MAX_REPORT_IMAGES} images`} disabled={busy || imageCount >= MAX_REPORT_IMAGES} onClick={() => picker.current?.click()}>
        <ImageIcon />
      </ChalkIconButton>
      <input
        ref={picker}
        type="file"
        accept={IMAGE_TYPES}
        multiple
        hidden
        tabIndex={-1}
        onChange={(event) => {
          onFiles([...(event.currentTarget.files ?? [])]);
          event.currentTarget.value = "";
        }}
      />
      {characters >= REPORT_COUNT_FROM ? (
        <span className="chalk-shell-report-count" aria-hidden="true">
          {characters} / {REPORT_MAX_CHARACTERS}
        </span>
      ) : null}
    </div>
  );
}

function ReportNotes({ voiceState, microphoneLiveInCall, notice }: { readonly voiceState: VoiceRecorderState; readonly microphoneLiveInCall: boolean; readonly notice: string }) {
  return (
    <>
      {voiceState.status === "recording" && microphoneLiveInCall ? (
        <p className="chalk-report-note" data-tone="warning">
          <MicIcon />
          Your mic is also on in the call, so people there can hear you.
        </p>
      ) : null}
      {voiceState.status === "requesting" ? <p className="chalk-report-note">Allow microphone access to record.</p> : null}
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

/** The attached images, their previews, and the shrinking still in flight. */
function useReportImages(busy: boolean) {
  const [list, setList] = useState<readonly ReportImage[]>([]);
  const [notice, setNotice] = useState("");
  // The source of truth, updated as each image lands, so Send reads every finished image without waiting for a render.
  const latest = useRef<readonly ReportImage[]>(list);
  const [pending] = useState(() => new Set<Promise<void>>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const commit = (next: readonly ReportImage[]) => {
    latest.current = next;
    setList(next);
  };
  const add = (files: readonly File[]) => {
    if (!files.length || busy) return;
    const { accepted, notice: rejected } = admitImages(latest.current.length + pending.size, files);
    setNotice(rejected ?? "");
    for (const file of accepted) {
      // Images shrink one after another, so they land in the order they were pasted or picked.
      const job: Promise<void> = queue.current
        .then(() => prepareReportImage(file))
        .catch(() => file)
        .then((prepared) => {
          if (!pending.delete(job)) return;
          commit([...latest.current, { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file: prepared, url: URL.createObjectURL(prepared) }]);
        });
      pending.add(job);
      queue.current = job;
    }
  };
  const remove = (id: string) => {
    setNotice("");
    const gone = latest.current.find((image) => image.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    commit(latest.current.filter((image) => image.id !== id));
  };
  const releaseAll = useCallback(() => {
    pending.clear();
    for (const image of latest.current) URL.revokeObjectURL(image.url);
  }, [pending]);
  const settled = async () => {
    await Promise.all(pending);
    return latest.current.map((image) => image.file);
  };
  return { list, notice, add, remove, releaseAll, settled };
}
