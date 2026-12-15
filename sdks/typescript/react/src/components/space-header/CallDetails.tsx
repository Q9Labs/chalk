import { lazy, Suspense, useState } from "react";
import { ChalkCopyButton, ChalkIconButton, ChalkSegmentedControl } from "../chalk-ui";
import { CopyRow, inviteSlug } from "../chalk-ui/CopyRow";
import { MenuIcon } from "../chalk-ui/MenuIcon";
import { InviteQR, canEncodeInviteQr } from "../chalk-ui/InviteQR";
import { ShellIcon } from "../control-bar/ShellIcon";
import { ConnectionBars } from "../connection-notice/ConnectionBars";
import { connectionQuality } from "./call-network";
import { CallMenuStyles } from "./CallMenuStyles";
import { HostControlRows } from "./HostControlRows";
import { RowIcon } from "./RowIcon";
import { detailsTitle, type SpaceHeaderProps } from "./space-header-contract";

// The charts load when the connection section first opens, so a call that never looks at them never downloads them.
const CallChartsView = lazy(() => import("./CallCharts").then((module) => ({ default: module.CallChartsView })));

export function CallDetails({
  shareUrl,
  spaceName,
  onClose,
  diagnostics = [],
  network,
  people,
  isRecording = false,
  colorScheme = "dark",
  onColorSchemeChange,
  sounds,
  onSoundsChange,
  onDialog,
  onReportProblem,
  revealConnection = false,
  hideShortcuts = false,
  revealQr,
  hostControls,
  popOut,
}: Pick<SpaceHeaderProps, "spaceName" | "shareUrl" | "hostControls" | "diagnostics" | "network" | "people" | "isRecording" | "colorScheme" | "onColorSchemeChange" | "onReportProblem" | "popOut"> & {
  /** Phones have no keyboard, so the phone sheet leaves the shortcuts row out. */
  readonly hideShortcuts?: boolean;
  readonly onClose: () => void;
  readonly sounds: boolean;
  readonly onSoundsChange: (enabled: boolean) => void;
  readonly onDialog: (kind: "shortcuts" | "report") => void;
  /** Opened from the connection chip: the Connection row starts expanded and ringed so the person sees where the chip led. */
  readonly revealConnection?: boolean;
  /** Opened at call start for a host who is alone: the menu is titled "Your call is ready" and the QR code starts expanded so the invite is one glance away. */
  readonly revealQr?: boolean;
}) {
  const link = shareUrl ?? (typeof location === "undefined" ? "" : location.href);
  const qr = canEncodeInviteQr(link);
  const [qrOpen, setQrOpen] = useState(revealQr === true);
  const summary = [isRecording ? "Recording" : null, people ? `${people.length} in call` : null].filter(Boolean).join(" · ");
  return (
    <div className="chalk-details">
      <CallMenuStyles />
      <div className="chalk-shell-details-heading">
        <div>
          <h2>{detailsTitle(spaceName, revealQr)}</h2>
          {summary ? (
            <p className="chalk-shell-details-sub">
              {isRecording ? <i aria-hidden="true" /> : null}
              {summary}
            </p>
          ) : null}
        </div>
        <ChalkIconButton aria-label="Close" size="sm" onClick={onClose}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
            <path d="m6 6 12 12M6 18 18 6" />
          </svg>
        </ChalkIconButton>
      </div>
      <CopyRow icon={<MenuIcon name="link" />} label="Copy invite link" text={link} shown={inviteSlug(link)} copiedText="Link copied" part="copy-invite-link" />
      {qr ? (
        <>
          <button type="button" className="chalk-shell-detail-action" aria-expanded={qrOpen} aria-controls="chalk-details-qr" onClick={() => setQrOpen(!qrOpen)}>
            <span className="chalk-shell-detail-lead">
              <RowIcon name="qr" />
            </span>
            <span className="chalk-shell-detail-label">QR code</span>
            <span className="chalk-shell-detail-trail">
              <ShellIcon name={qrOpen ? "up2" : "down"} size={16} />
            </span>
          </button>
          <div id="chalk-details-qr" hidden={!qrOpen} className="chalk-shell-qr-card">
            {qrOpen ? <InviteQR value={link} /> : null}
          </div>
        </>
      ) : (
        <p className="chalk-shell-detail-helper">This link is too long for a QR code. Copy the link to share it.</p>
      )}
      <HostControlRows controls={hostControls} />
      <SessionAndConnection diagnostics={diagnostics} network={network} revealConnection={revealConnection} />
      <div className="chalk-shell-sep" />
      <div className="chalk-details-row">
        <span className="chalk-shell-detail-lead">
          <RowIcon name="sun" />
        </span>
        <span className="chalk-shell-detail-label">Appearance</span>
        <ChalkSegmentedControl
          size="compact"
          label="Appearance"
          value={colorScheme}
          options={[
            { value: "dark", label: "Dark" },
            { value: "light", label: "Light" },
          ]}
          onValueChange={(next) => onColorSchemeChange?.(next)}
        />
      </div>
      <button type="button" role="switch" aria-label="Sounds" aria-checked={sounds} className="chalk-shell-detail-action" onClick={() => onSoundsChange(!sounds)}>
        <span className="chalk-shell-detail-lead">
          <RowIcon name="bell" />
        </span>
        <span className="chalk-shell-detail-label">Sounds</span>
        <span className="chalk-switch" aria-checked={sounds} aria-hidden="true">
          <span />
        </span>
      </button>
      <PopOutSwitch popOut={popOut} />
      {hideShortcuts ? null : (
        <button type="button" className="chalk-shell-detail-action" aria-haspopup="dialog" onClick={() => onDialog("shortcuts")}>
          <span className="chalk-shell-detail-lead">
            <RowIcon name="keyboard" />
          </span>
          <span className="chalk-shell-detail-label">Keyboard shortcuts</span>
          <span className="chalk-shell-detail-trail">
            <ShellIcon name="right" size={16} />
          </span>
        </button>
      )}
      {onReportProblem ? (
        <>
          <div className="chalk-shell-sep" />
          <button type="button" className="chalk-shell-detail-action" aria-haspopup="dialog" onClick={() => onDialog("report")}>
            <span className="chalk-shell-detail-lead">
              <RowIcon name="flag" />
            </span>
            <span className="chalk-shell-detail-label">Report a problem</span>
            <span className="chalk-shell-detail-trail">
              <ShellIcon name="right" size={16} />
            </span>
          </button>
        </>
      ) : null}
    </div>
  );
}

/** Whether the call floats itself when the person switches tabs. */
function PopOutSwitch({ popOut }: { readonly popOut: SpaceHeaderProps["popOut"] }) {
  if (!popOut) return null;
  return (
    <button type="button" role="switch" aria-label="Pop out when I switch tabs" aria-checked={popOut.auto} className="chalk-shell-detail-action" onClick={() => popOut.onAutoChange(!popOut.auto)}>
      <span className="chalk-shell-detail-lead">
        <ShellIcon name="popOut" size={18} />
      </span>
      <span className="chalk-shell-detail-label">Pop out when I switch tabs</span>
      <span className="chalk-switch" aria-checked={popOut.auto} aria-hidden="true">
        <span />
      </span>
    </button>
  );
}

/** The session ID row, then the Connection row that opens on the charts and the device facts. */
function SessionAndConnection({ diagnostics = [], network, revealConnection }: Pick<SpaceHeaderProps, "diagnostics" | "network"> & { readonly revealConnection: boolean }) {
  const [details, setDetails] = useState(revealConnection);
  const quality = network ? connectionQuality(network) : null;
  // The session ID gets its own row so support can ask for it without anyone opening Connection. Copy diagnostics still includes it.
  const session = diagnostics.find(({ label }) => label === "Session")?.value;
  const facts = diagnostics.filter(({ label }) => label !== "Connection" && label !== "Session");
  return (
    <>
      {session || (network && quality) ? <div className="chalk-shell-sep" /> : null}
      {session ? <CopyRow icon={<RowIcon name="id" />} label="Session ID" text={session} shown={session} copiedText="Session ID copied" part="copy-session-id" mono /> : null}
      {network && quality ? (
        <>
          <button type="button" className="chalk-shell-detail-action" data-ringed={revealConnection || undefined} aria-expanded={details} aria-controls="chalk-details-connection" onClick={() => setDetails(!details)}>
            <span className="chalk-shell-detail-lead">
              <ConnectionBars level={quality.level} />
            </span>
            <span className="chalk-shell-detail-label">Connection</span>
            <span className="chalk-shell-detail-value" data-tone={quality.tone}>
              {quality.word}
              <ShellIcon name={details ? "up2" : "down"} size={16} />
            </span>
          </button>
          {quality.helper ? <p className="chalk-shell-detail-helper">{quality.helper}</p> : null}
          <div id="chalk-details-connection" hidden={!details}>
            {details && network.samples && network.samples.length > 1 ? (
              <Suspense fallback={null}>
                <CallChartsView samples={network.samples} />
              </Suspense>
            ) : null}
            {facts.length ? (
              <dl className="chalk-shell-diagnostics">
                {facts.map(({ label, value }) => (
                  <div key={label} style={{ display: "contents" }}>
                    <dt>{label}</dt>
                    <dd dir="ltr">{value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <div className="chalk-shell-diagnostics-copy">
              <ChalkCopyButton text={diagnostics.map(({ label, value }) => `${label}: ${value}`).join("\n")} label="Copy diagnostics" announcement="Diagnostics copied" showLabel />
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
