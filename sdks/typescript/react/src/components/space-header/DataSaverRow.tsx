import { ChalkSegmentedControl } from "../chalk-ui";
import { RowIcon } from "./RowIcon";
import type { CallDataSaver } from "./space-header-contract";

const HELP = {
  off: "Uses less data on a weak or metered connection. Others still see and hear you as before.",
  low_video: "Only the speaker's video comes through, in low quality. Shared screens still show.",
  audio_only: "No one's video comes through. You still hear everyone and see shared screens.",
} as const;

/** The call menu's Data Saver row: off, the speaker's video only, or audio only. */
export function DataSaverRow({ dataSaver }: { readonly dataSaver: CallDataSaver | undefined }) {
  if (!dataSaver) return null;
  return (
    <>
      <div className="chalk-shell-sep" />
      <div className="chalk-details-row" data-part="data-saver-row">
        <span className="chalk-shell-detail-lead">
          <RowIcon name="dataSaver" />
        </span>
        <span className="chalk-shell-detail-label">Data Saver</span>
        <ChalkSegmentedControl
          size="compact"
          label="Data Saver"
          value={dataSaver.mode}
          options={[
            { value: "off", label: "Off" },
            { value: "low_video", label: "Speaker" },
            { value: "audio_only", label: "Audio" },
          ]}
          onValueChange={dataSaver.onChange}
        />
      </div>
      <p className="chalk-shell-detail-helper">{HELP[dataSaver.mode]}</p>
    </>
  );
}
