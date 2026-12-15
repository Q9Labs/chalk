// Turns two capture runs into the verdict: layout findings the branch adds over master, and changed screens.

/** @typedef {{ check: string, key: string, detail: string }} Finding */

const id = (finding) => `${finding.check}|${finding.key}`;

/**
 * Findings a reviewer looked at and accepted, one per frame, each with the reason. A frame or finding not named here still blocks.
 * @type {{ frame: string, check: string, key: string, reason: string }[]}
 */
const ACCEPTED_FINDINGS = [
  {
    frame: "settings@tablet-dark.1",
    check: "control-covered",
    key: "button[Video tile for Alex]",
    reason: "The open microphone menu lies over the self-view tile at tablet width. The dock lost its Present button (Present moved into the Share menu), so it re-centered and the menu moved 26px right.",
  },
  {
    frame: "pre-join@desktop-dark.1",
    check: "control-covered",
    key: "button[Turn on microphone]",
    reason: "The pre-join step now starts with the microphone and camera off, so the preview shows its Turn on buttons, and the open microphone menu lies over them as it lies over the rest of the preview.",
  },
  {
    frame: "pre-join@desktop-dark.1",
    check: "control-covered",
    key: "button[Turn on camera]",
    reason: "The pre-join step now starts with the microphone and camera off, so the preview shows its Turn on buttons, and the open microphone menu lies over them as it lies over the rest of the preview.",
  },
  {
    frame: "pre-join@desktop-light.1",
    check: "control-covered",
    key: "button[Turn on microphone]",
    reason: "The pre-join step now starts with the microphone and camera off, so the preview shows its Turn on buttons, and the open microphone menu lies over them as it lies over the rest of the preview.",
  },
  {
    frame: "pre-join@desktop-light.1",
    check: "control-covered",
    key: "button[Turn on camera]",
    reason: "The pre-join step now starts with the microphone and camera off, so the preview shows its Turn on buttons, and the open microphone menu lies over them as it lies over the rest of the preview.",
  },
  {
    frame: "details@desktop-dark.1",
    check: "control-overlap",
    key: "button[Video tile for Nora Patel] + button[role=switch][Pop out when I switch tabs]",
    reason: 'The call details panel gains a "Pop out when I switch tabs" switch above Keyboard shortcuts. The panel floats over the stage as it always has, so the new row lies over the speaker\'s tile the way the Sounds row above it does.',
  },
  {
    frame: "details@desktop-light.1",
    check: "control-overlap",
    key: "button[Video tile for Nora Patel] + button[role=switch][Pop out when I switch tabs]",
    reason: 'The call details panel gains a "Pop out when I switch tabs" switch above Keyboard shortcuts. The panel floats over the stage as it always has, so the new row lies over the speaker\'s tile the way the Sounds row above it does.',
  },
  {
    frame: "details@tablet-dark.1",
    check: "control-overlap",
    key: "button[Video tile for Nora Patel] + button[role=switch][Pop out when I switch tabs]",
    reason: 'The call details panel gains a "Pop out when I switch tabs" switch above Keyboard shortcuts. The panel floats over the stage as it always has, so the new row lies over the speaker\'s tile the way the Sounds row above it does.',
  },
  ...["board@desktop-dark.1", "board@desktop-dark.2", "board@desktop-light.1", "board@desktop-light.2", "notices-join@desktop-light.0", "notices@desktop-dark.0"].map((frame) => ({
    frame,
    check: "control-overlap",
    key: 'button[Add a file] + div"Selected shape actionsStrokeBa"',
    reason:
      "The Board's tool island gains an Add a file button at its end. The other control is Excalidraw's focusable canvas container (tabindex 0, its text starts with a hidden \"Selected shape actions\" heading), which fills the Board; the island floats over that canvas on purpose, as every other island button does.",
  })),
];

const accepted = (frame, finding) => ACCEPTED_FINDINGS.some((entry) => entry.frame === frame && entry.check === finding.check && entry.key === finding.key);

/**
 * A finding blocks only when master's same frame lacks it. A frame master does not have (a new state) has no baseline,
 * so all of its findings count. A journey that failed to run always blocks, even when master's failed too: a journey that
 * never ran checked nothing, and a check that skips a journey in silence is how a bug goes unseen.
 * @param {{ frame: string, journey: string, size: string, scheme: string, label: string, findings: Finding[] }[]} headFrames
 * @param {{ frame: string, findings: Finding[] }[]} baseFrames
 */
export function newFindings(headFrames, baseFrames) {
  const base = new Map(baseFrames.map((frame) => [frame.frame, new Set(frame.findings.map(id))]));
  const baseJourneyFailed = new Set(baseFrames.filter((frame) => frame.step === -1).map((frame) => frame.frame.replace(/\.error$/u, "")));
  const result = [];
  for (const frame of headFrames) {
    const known = base.get(frame.frame);
    for (const finding of frame.findings) {
      if (finding.check !== "journey-failed" && known?.has(id(finding))) continue;
      if (accepted(frame.frame, finding)) continue;
      if (!known && baseJourneyFailed.has(frame.frame.replace(/\.\d+$/u, ""))) continue;
      result.push({ frame: frame.frame, journey: frame.journey, size: frame.size, scheme: frame.scheme, label: frame.label, ...finding });
    }
  }
  return result;
}

/** Findings that master has and the branch fixed, for the comment's good news. */
function fixedFindings(headFrames, baseFrames) {
  return newFindings(baseFrames, headFrames).length;
}
