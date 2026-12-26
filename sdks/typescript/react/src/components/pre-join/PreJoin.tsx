import { useCallback, useRef, useState, type ReactNode } from "react";
import { useMediaQuery } from "@q9labsai/chalk-whiteboard/media-query";
import { usePreJoinDevices, type PreJoinDevices, type PreJoinJoinOptions } from "../../pre-join/usePreJoinDevices";
import { chalkThemeStyle, type ChalkTheme } from "../../theme";
import { ShellStyles } from "../control-bar/ShellStyles";
import { LobbyParticipants, type LobbyParticipant } from "../lobby/LobbyParticipants";
import { AccessCard, type AccessReason } from "./AccessCard";
import { DeviceRows, DevicesSheetRow } from "./DeviceRows";
import { BottomSheet, SAFE_BOTTOM } from "./Overlay";
import { PreviewTile } from "./PreviewTile";
import { Spinner } from "./Spinner";

/** One column on phones and tablets, two columns when the preview and the form fit side by side. */
const STACKED = "(max-width: 1023px)";

/** Only exceptions get words: with everything on, the line stays empty. */
function joinNote({ microphone, camera }: PreJoinJoinOptions): ReactNode {
  if (!microphone && !camera)
    return (
      <>
        You&rsquo;ll join with <b className="font-semibold text-[var(--chalk-text)]">mic and camera off</b>.
      </>
    );
  if (!microphone)
    return (
      <>
        You&rsquo;ll join <b className="font-semibold text-[var(--chalk-text)]">muted</b>.
      </>
    );
  if (!camera)
    return (
      <>
        You&rsquo;ll join with your <b className="font-semibold text-[var(--chalk-text)]">camera off</b>.
      </>
    );
  return null;
}

/** What the visitor chose: the devices to hand to `client.join()` and the name to join as. */
export type PreJoinResult = PreJoinJoinOptions & { readonly displayName: string };

/** The step on its own, for a page that already carries `data-chalk` and a theme and runs the join itself. */
export type PreJoinStepProps = {
  readonly spaceName?: string;
  /**
   * The name to join as. With `onDisplayNameChange` the field is controlled. Without it, a non-empty name is the host app's identity
   * and the field stays hidden; an empty or missing name shows a field the step owns.
   */
  readonly displayName?: string;
  readonly onDisplayNameChange?: (name: string) => void;
  /** The visitor pressed Join: fields lock and the preview keeps running until the call replaces this step. */
  readonly joining?: boolean;
  /** Called when the visitor presses Join, with what to hand to `client.join()`. */
  readonly onJoin: (join: PreJoinResult) => void;
  /** Who is already in the call. Leave it out until the roster is known; an empty list says nobody is here yet. */
  readonly participants?: readonly LobbyParticipant[];
  /** Seeds the toggles, for example with the devices the visitor had when a reload interrupted the call. Both start off otherwise. */
  readonly initialDevices?: Pick<PreJoinJoinOptions, "microphone" | "camera">;
  /**
   * Starts with the permission card closed on a phone, where it covers the form and takes the focus. For a visitor who is
   * already typing their name when the step appears. Pressing a device control opens the card.
   */
  readonly accessCardClosed?: boolean;
};

/** The drop-in step: its own themed root, and the call rendered in its place once the visitor joins. */
export type PreJoinProps = Omit<PreJoinStepProps, "onJoin"> & {
  readonly onJoin?: PreJoinStepProps["onJoin"];
  /**
   * Renders the call once the visitor joins, in place of this step, so one element covers both:
   * `<PreJoin>{(join) => <Chalk space={space} getAccess={getAccess} defaults={join} displayName={join.displayName} />}</PreJoin>`.
   * The preview stops before the call mounts, so the camera and microphone are never captured twice.
   */
  readonly children?: (join: PreJoinResult) => ReactNode;
  /** Gives the step its own themed root. Leave it out inside an element that already carries `data-chalk` and a theme. */
  readonly theme?: ChalkTheme;
};

/** Who is already in the call. Nothing shows until the roster is known, and an empty roster says so. */
function Lobby({ participants }: { readonly participants?: readonly LobbyParticipant[] }) {
  if (participants?.length === 0) return <p className="m-0 text-(length:--type-body-sm) text-[var(--chalk-muted-text)]">Nobody else is here yet</p>;
  return <LobbyParticipants participants={participants} />;
}

/** The name to join as: the host's when it controls the field or already knows who joins, otherwise what the visitor types here. */
function useJoinName(supplied: string | undefined, onChange: ((name: string) => void) | undefined) {
  const [own, setOwn] = useState(supplied ?? "");
  const hostIdentity = !onChange && (supplied?.trim() ?? "") !== "";
  return { displayName: onChange || hostIdentity ? (supplied ?? "") : own, changeName: onChange ?? setOwn, hostIdentity };
}

function NameField({ displayName, onChange, joining }: { readonly displayName: string; readonly onChange: (name: string) => void; readonly joining: boolean }) {
  return (
    <>
      <label htmlFor="join-display-name" className="text-(length:--type-body-sm) font-semibold">
        Your name
      </label>
      {/* 16px or more: iOS Safari zooms the page into a smaller field and stays zoomed after the join. */}
      <input
        id="join-display-name"
        autoComplete="name"
        autoFocus={displayName.trim() === ""}
        readOnly={joining}
        value={displayName}
        onChange={(event) => onChange(event.target.value)}
        className={`h-12 w-full rounded-xl border border-[var(--chalk-app-line-strong)] bg-[var(--chalk-app-panel)] px-4 text-(length:--type-lead) ${joining ? "text-[var(--chalk-muted-text)]" : "text-[var(--chalk-app-text)]"} outline-none focus-visible:ring-2 focus-visible:ring-[var(--chalk-app-control-active-line)]`}
      />
    </>
  );
}

/** The step before the call, ready to drop into any app: see yourself, hear yourself, press Join, and the call takes over. */
export function PreJoin({ theme, children, onJoin, ...props }: PreJoinProps) {
  const [joined, setJoined] = useState<PreJoinResult | null>(null);
  if (children && joined) return children(joined);
  const step = (
    <PreJoinStep
      {...props}
      onJoin={(join) => {
        onJoin?.(join);
        if (children) setJoined(join);
      }}
    />
  );
  if (!theme) return step;
  const colorScheme = theme.colorScheme ?? "dark";
  return (
    <div data-chalk data-chalk-theme={colorScheme} className="chalk-root h-full min-h-0 w-full" style={chalkThemeStyle(theme, colorScheme)}>
      {step}
    </div>
  );
}

/** Which permission card the access state calls for, if any. */
function accessReason(access: PreJoinDevices["access"]): AccessReason | null {
  if (access === "blocked") return "blocked";
  return access === "ask" || access === "requesting" ? "ask" : null;
}

/** Join, and the line under it that names any input the visitor joins without. */
function JoinButton({ ready, joining, stacked, joinOptions }: { readonly ready: boolean; readonly joining: boolean; readonly stacked: boolean; readonly joinOptions: PreJoinJoinOptions }) {
  // Join is disabled while the browser's permission is read, so it takes focus the first time it can: Enter then joins.
  // The ref callback changes with `ready`, so React calls it again once the button is enabled.
  const focused = useRef(false);
  const focusOnce = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!ready || !button || focused.current || document.activeElement !== document.body) return;
      focused.current = true;
      button.focus();
    },
    [ready],
  );
  return (
    <div className={stacked ? "sticky bottom-0 -mx-5 grid gap-2 bg-[var(--chalk-app-canvas)] px-5 pt-3" : "grid gap-2"} style={stacked ? SAFE_BOTTOM : undefined}>
      <button ref={focusOnce} type="submit" data-part="pill-button" data-chalk-variant="solid" data-chalk-tone="neutral" className="chalk-pill-button mt-1 w-full" style={{ height: "var(--space-12)", fontSize: "var(--type-lead)" }} disabled={!ready} aria-busy={joining || undefined}>
        {joining ? (
          <>
            <Spinner size={18} />
            Joining…
          </>
        ) : (
          "Join call"
        )}
      </button>
      <p role="status" style={{ minHeight: "var(--space-5)" }} className="text-center text-(length:--type-caption) leading-snug text-[var(--chalk-muted-text)]">
        {joining ? null : joinNote(joinOptions)}
      </p>
    </div>
  );
}

/** The step before the call: see yourself, hear yourself, press Join. */
export function PreJoinStep({ spaceName, displayName: suppliedName, onDisplayNameChange, joining = false, onJoin, participants, initialDevices, accessCardClosed = false }: PreJoinStepProps) {
  const devices = usePreJoinDevices({ initialDevices });
  const { displayName, changeName, hostIdentity } = useJoinName(suppliedName, onDisplayNameChange);
  const stacked = useMediaQuery(STACKED);
  const [dismissed, setDismissed] = useState(accessCardClosed && stacked);
  const { access } = devices;
  const reason = dismissed || joining ? null : accessReason(access);
  const named = displayName.trim() !== "";
  // A visitor who dismissed the card while the browser prompt is still open can join with devices off.
  const ready = named && !joining && access !== "checking" && (access !== "requesting" || dismissed);
  const askAgain = () => setDismissed(false);
  const toggle = (device: "microphone" | "camera") => {
    if (access !== "granted") return askAgain();
    if (device === "microphone") devices.setMicrophoneOn(!devices.microphoneOn);
    else devices.setCameraOn(!devices.cameraOn);
  };
  const card = reason ? <AccessCard reason={reason} requesting={access === "requesting"} onDismiss={() => setDismissed(true)} onAllow={devices.requestAccess} /> : null;

  const title = <h1 className="text-(length:--type-headline) font-semibold leading-snug">{spaceName ?? "Join the call"}</h1>;
  const lobby = <Lobby participants={participants} />;
  const preview = (
    <>
      <ShellStyles />
      <PreviewTile devices={devices} displayName={displayName} locked={joining} dimmed={reason !== null} onToggle={toggle}>
        {card && !stacked ? <div className="absolute left-1/2 top-1/2 z-10 w-80 -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--chalk-line-strong)] bg-[var(--chalk-popover)]">{card}</div> : null}
      </PreviewTile>
    </>
  );
  const rows = stacked ? <DevicesSheetRow devices={devices} locked={joining} onNeedAccess={askAgain} /> : <DeviceRows devices={devices} locked={joining} onNeedAccess={askAgain} />;
  const form = (
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) onJoin({ ...devices.commit(), displayName: displayName.trim() });
      }}
    >
      {hostIdentity ? null : <NameField displayName={displayName} onChange={changeName} joining={joining} />}
      <JoinButton ready={ready} joining={joining} stacked={stacked} joinOptions={devices.joinOptions} />
    </form>
  );

  const sheet =
    card && stacked ? (
      <BottomSheet label="Camera and microphone" onClose={() => setDismissed(true)}>
        {card}
      </BottomSheet>
    ) : null;
  if (stacked)
    return (
      <div className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-[var(--chalk-app-canvas)] px-5 pt-6 text-[var(--chalk-app-text)]">
        <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col gap-3">
          {title}
          {lobby}
          {preview}
          {rows}
          <div className="flex flex-1 flex-col justify-end">{form}</div>
        </div>
        {sheet}
      </div>
    );
  return (
    <div className="flex h-full min-h-0 w-full justify-center overflow-y-auto bg-[var(--chalk-app-canvas)] px-6 py-10 text-[var(--chalk-app-text)]">
      <div className="m-auto grid items-start gap-14" style={{ gridTemplateColumns: "600px 320px" }}>
        <div className="grid gap-3">
          {preview}
          {rows}
        </div>
        <div className="flex h-[338px] flex-col justify-center gap-5">
          {title}
          {lobby}
          {form}
        </div>
      </div>
    </div>
  );
}
