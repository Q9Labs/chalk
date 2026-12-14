import { SpaceClientError, type ClientFailure, type MediaSource, type ScreenShareOptions } from "@q9labsai/chalk-client";
import { readThemePreference, persistThemePreference, type ThemePreference } from "../lib/theme";
import { useEffect, useState } from "react";
import { Chalk, ChalkProvider, ControlBar, SpaceHeader } from "@q9labsai/chalk-react";
import { createCallStateClient, HOST, PEOPLE, liveSnapshot } from "./fixtures";
import type { CallState } from "./states";
import { installSpeechLikeMicrophone, ReportPreview } from "./report-preview";
import type { ProblemReport } from "@q9labsai/chalk-react";

type ShellOptions = { readonly browserCameras: boolean; readonly cameraOn: boolean; readonly privatePermission: boolean; readonly host: boolean; readonly network?: "steady" | "unstable"; readonly blocked: boolean; readonly paged: boolean; readonly singleCamera: boolean };

/** The fixture client for the shell checks. Its commands write what they did to the page through `setCommand`. */
function createShellClient({ browserCameras, cameraOn, host, network, blocked, paged, singleCamera }: ShellOptions, setCommand: (command: string) => void) {
  const snapshot = liveSnapshot({ self: browserCameras ? { camera: cameraOn } : undefined, others: paged ? PEOPLE : PEOPLE.slice(0, 7), capabilities: host ? HOST : undefined, network, recording: network !== undefined });
  const instance = createCallStateClient({
    ...snapshot,
    media: {
      ...snapshot.media,
      devices: {
        microphones: [
          { deviceId: "mic-1", label: "Built-in Microphone" },
          { deviceId: "mic-2", label: "Headset Microphone" },
        ],
        cameras: browserCameras ? [] : [{ deviceId: "cam-1", label: "Built-in Camera" }, ...(singleCamera ? [] : [{ deviceId: "cam-2", label: "External Camera" }])],
        speakers: [{ deviceId: "speaker-1", label: "Built-in Speakers" }],
      },
      selection: { microphone: "mic-1", camera: browserCameras ? null : "cam-1", speaker: "speaker-1" },
      local: blocked ? { ...snapshot.media.local, microphone: { ...snapshot.media.local.microphone, state: "failed" }, camera: { ...snapshot.media.local.camera, state: "unavailable" } } : snapshot.media.local,
    },
  });
  return {
    ...instance,
    media: {
      ...instance.media,
      selectCamera: async (deviceId: string) => {
        await instance.media.selectCamera(deviceId);
        setCommand(`Selected camera: ${deviceId}`);
      },
      setScreenShareEnabled: async (enabled: boolean, options?: ScreenShareOptions) => {
        setCommand(JSON.stringify({ enabled, ...options }));
        await instance.media.setScreenShareEnabled(enabled, options);
      },
    },
    endEpisode: async () => {
      setCommand("Ended call");
      await instance.endEpisode();
    },
  };
}

/** Real cameras for the browser-camera check: reads them, or only lists them when permission is private, and stops the stream on unmount. */
function useBrowserCameras(client: ReturnType<typeof createShellClient>, { browserCameras, cameraOn, privatePermission }: Pick<ShellOptions, "browserCameras" | "cameraOn" | "privatePermission">) {
  useEffect(() => {
    if (!browserCameras) return;
    let cancelled = false;
    let stream: MediaStream | undefined;
    if (privatePermission) {
      void navigator.mediaDevices.enumerateDevices().then((devices) => {
        if (!cancelled) client.updateSnapshot((snapshot) => ({ ...snapshot, media: { ...snapshot.media, devices: { ...snapshot.media.devices, cameras: devices.filter((device) => device.kind === "videoinput") } } }));
      });
      return () => {
        cancelled = true;
      };
    }
    void navigator.mediaDevices.getUserMedia({ video: true, audio: false }).then(async (captured) => {
      stream = captured;
      if (cancelled) {
        captured.getTracks().forEach((track) => track.stop());
        return;
      }
      const track = captured.getVideoTracks()[0];
      if (track) track.enabled = cameraOn;
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "videoinput").map(({ deviceId, label, groupId, kind }) => ({ deviceId, label, groupId, kind }));
      if (cancelled) return;
      client.updateSnapshot((snapshot) => ({
        ...snapshot,
        media: {
          ...snapshot.media,
          devices: { ...snapshot.media.devices, cameras },
          selection: { ...snapshot.media.selection, camera: cameras[0]?.deviceId ?? null },
          local: { ...snapshot.media.local, camera: { ...snapshot.media.local.camera, track: track ?? null } },
        },
      }));
    });
    return () => {
      cancelled = true;
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [browserCameras, cameraOn, privatePermission, client]);
}

function ShellCall({
  browserCameras = false,
  cameraOn = false,
  privatePermission = false,
  host = false,
  report = false,
  reportMedia = false,
  network,
  blocked = false,
  paged = false,
  singleCamera = false,
  initialColorScheme,
}: {
  readonly browserCameras?: boolean;
  readonly cameraOn?: boolean;
  readonly privatePermission?: boolean;
  readonly host?: boolean;
  readonly report?: boolean;
  /** Shows what the web app would post for a report with a voice note or images. */
  readonly reportMedia?: boolean;
  readonly network?: "steady" | "unstable";
  readonly blocked?: boolean;
  readonly paged?: boolean;
  readonly singleCamera?: boolean;
  readonly initialColorScheme?: ThemePreference;
}) {
  const [command, setCommand] = useState("");
  const [sent, setSent] = useState<ProblemReport>();
  const [colorScheme, setColorScheme] = useState(() => initialColorScheme ?? readThemePreference(document.cookie));
  const options = { browserCameras, cameraOn, privatePermission, host, network, blocked, paged, singleCamera };
  const [client] = useState(() => createShellClient(options, setCommand));
  useBrowserCameras(client, options);
  return (
    <main className="h-dvh min-h-0 w-full overflow-hidden">
      <Chalk
        theme={{ colorScheme }}
        onColorSchemeChange={(next) => {
          setColorScheme(next);
          persistThemePreference(next);
        }}
        client={client}
        spaceName="Team call"
        shareUrl="https://chalkmeet.com/team-call"
        onReportProblem={
          report || reportMedia
            ? async (sentReport) => {
                setCommand(`Reported: ${sentReport.description}`);
                if (reportMedia) setSent(sentReport);
              }
            : undefined
        }
        onLeft={() => {
          setCommand("Left call");
        }}
      />
      <output className="sr-only" aria-label="Last shell command">
        {command}
      </output>
      {reportMedia ? <ReportPreview report={sent} /> : null}
    </main>
  );
}
function ShellSeams() {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<(ClientFailure & { source?: MediaSource }) | null>(null);
  const [client] = useState(() => {
    const instance = createCallStateClient(liveSnapshot());
    return {
      ...instance,
      media: {
        ...instance.media,
        setMicrophoneEnabled: async () => {
          throw new SpaceClientError({ code: "media.permission_denied", recoverable: true, message: "Microphone access was blocked" });
        },
        setCameraEnabled: async () => {
          throw new SpaceClientError({ code: "media.device_not_found", recoverable: true, message: "Camera was not found" });
        },
        setScreenShareEnabled: async () => {
          throw new Error("Screen capture failed");
        },
      },
    };
  });
  const toggle = () => setOpen((current) => !current);
  return (
    <main data-chalk data-chalk-theme="dark" data-part="call-frame" className="chalk-root chalk-frame" style={{ height: "100dvh" }}>
      <ChalkProvider client={client}>
        <SpaceHeader spaceName="Shell seams" callLinkOpen={open} onCallLinkToggle={toggle} />
        <div className="chalk-frame-dock">
          <ControlBar buttons={["mic", "video", "screenshare"]} onCommandError={(error, source) => setFailure(error ? { code: error.code, message: error.message, recoverable: error.recoverable, source } : null)} />
        </div>
      </ChalkProvider>
      <output aria-label="Shell failure" className="sr-only">
        {JSON.stringify(failure)}
      </output>
    </main>
  );
}
export const SHELL_STATES: readonly CallState[] = [
  { id: "shell-browser-camera-on", title: "Shell browser camera on", render: () => <ShellCall browserCameras cameraOn /> },
  { id: "shell-browser-cameras", title: "Shell browser cameras", render: () => <ShellCall browserCameras /> },
  { id: "shell-browser-permission", title: "Shell camera permission from private preview", render: () => <ShellCall browserCameras privatePermission /> },
  { id: "shell-seams", title: "Shell merge seams", render: () => <ShellSeams /> },
  { id: "shell-call", title: "Shell guest", render: () => <ShellCall /> },
  { id: "shell-light", title: "Shell guest in Light", render: () => <ShellCall initialColorScheme="light" /> },
  { id: "shell-host-light", title: "Shell host in Light", render: () => <ShellCall host initialColorScheme="light" /> },
  { id: "shell-single-camera", title: "Shell with one camera", render: () => <ShellCall singleCamera /> },
  { id: "shell-host", title: "Shell host", render: () => <ShellCall host /> },
  { id: "shell-report", title: "Shell report callback", render: () => <ShellCall report /> },
  { id: "shell-report-light", title: "Shell report callback, Light", render: () => <ShellCall report initialColorScheme="light" /> },
  {
    id: "shell-report-media",
    title: "Shell report with voice note and images",
    render: () => {
      installSpeechLikeMicrophone();
      return <ShellCall reportMedia />;
    },
  },
  {
    id: "shell-report-media-light",
    title: "Shell report with voice note and images, Light",
    render: () => {
      installSpeechLikeMicrophone();
      return <ShellCall reportMedia initialColorScheme="light" />;
    },
  },
  { id: "shell-menu", title: "Shell call menu with connection charts", render: () => <ShellCall report network="steady" /> },
  { id: "shell-menu-light", title: "Shell call menu with connection charts, Light", render: () => <ShellCall report network="steady" initialColorScheme="light" /> },
  { id: "shell-menu-unstable", title: "Shell call menu with an unstable connection", render: () => <ShellCall report network="unstable" /> },
  { id: "shell-blocked", title: "Shell devices unavailable", render: () => <ShellCall blocked /> },
  { id: "shell-paged", title: "Shell phone pagination", render: () => <ShellCall paged /> },
];
