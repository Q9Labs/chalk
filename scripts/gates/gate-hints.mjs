// What to do next when a Gate lane fails. `pnpm gate` prints these after the run, so an agent or a new contributor needs
// the one command and not the Gate's internals. A hint names the command or the file to edit, never "see the log".

/** Hints chosen by what the failure output says. The first match per line of output wins; each hint prints once. */
export const outputHints = [
  [/Unclaimed source (?:file|directory): (\S+?)\.(?:\s|$)/, (match) => `${match[1]} is not in the feature map: add it to its feature's paths in features.json (node scripts/gates/feature-map.mjs --path ${match[1]} shows the owner).`],
  [/(\S+) grew from \d+ to \d+ lines/, (match) => `${match[1]} may not grow: move the new code to its own file (scripts/gates/ratchets.json holds the baseline; a file that shrank is locked in with node scripts/gates/ratchets.mjs --write).`],
  [/(\S+) has \d+ lines; new files stay at/, (match) => `${match[1]} is a new file over 300 lines: split it by responsibility.`],
  [/ (?:ast-grep-ignore|fallow-ignore|eslint-disable|oxlint-disable|credo:disable) has no reason/, () => "A suppression needs a reason: end the comment with ` -- <why this check is wrong here>` (credo: put the reason in a comment on the line above)."],
  [/(?:ast-grep-ignore|fallow-ignore|eslint-disable|oxlint-disable|credo:disable) in (\S+) rose from/, (match) => `Suppressions in ${match[1]} may only fall: fix what the check flagged instead of adding an ignore.`],
  [/ignoreUntil \d{4}-\d{2}-\d{2} has passed/, () => "An ignoreUntil date passed: re-check the advisory, then renew the date with a dated note or delete the ignore (osv-scanner.toml)."],
  [/should read: .*uses:|which has no entry in \.github\/action-pins\.json/, () => "A GitHub Action is off its pin: run node scripts/gates/pins.mjs --write (a new action needs an entry in .github\/action-pins.json first)."],
  [/(\S+): nothing calls this script/, (match) => `${match[1]} has no caller: call it from a package.json script or a workflow, or delete it.`],
  [/(\S+): blocks merge but/, (match) => `${match[1]} in scripts/gates/checks.json breaks a register rule: read the message above, then run node scripts/gates/check-register.mjs.`],
  [/no register entry|no ([a-z]+) by this name exists/, () => "The checks register is out of step: add or remove the entry in scripts/gates/checks.json, then run node scripts/gates/check-register.mjs."],
  [/check:generated failed .*Fix: ([^\n]+)/, (match) => `Generated files are stale: ${match[1]}.`],
  [/Format issues found/, () => "Formatting: run pnpm run format."],
  [/Nothing is in scope/, () => "Nothing changed to check: stage your files, or run pnpm gate --base origin/master, or pnpm gate --full."],
];

/** One line per Gate lane that failed, for the lanes whose failure output carries no instruction of its own. */
export const laneHints = {
  scope: "Nothing was in scope: stage your files or pass --base origin/master.",
  format: "pnpm run format rewrites every file the formatter owns.",
  oxlint: "pnpm run lint:oxlint prints each violation with its rule; fix the code, not the rule.",
  types: "pnpm run check-types prints the type errors with their file and line.",
  tests: "pnpm run test runs the same unit tests; add a workspace filter to run one package.",
  "feature-map": "node scripts/gates/feature-map.mjs lists every unclaimed file; claim each in features.json.",
  references: "node scripts/gates/references.mjs lists each script nothing calls, each workflow path that does not exist and each action off its pin.",
  ratchets: "node scripts/gates/ratchets.mjs lists each number that rose; a file may not grow, a count may not rise, a suppression needs a reason.",
  register: "node scripts/gates/check-register.mjs lists each register problem; the register is scripts/gates/checks.json.",
  generated: "pnpm run regen rewrites the generated files; commit the result.",
  "ast-grep": "pnpm gate --lane ast-grep lists each rule hit with its rule id and the reason it exists.",
  fallow: "pnpm gate --lane fallow lists the dead code, duplication and complexity it found.",
  complexity: "pnpm gate --lane complexity names each function over the complexity limit; split it, do not add a suppression.",
  contracts: "pnpm run contract:check shows which generated contract drifted; the fix is in the contract source, then pnpm run regen.",
  depcruise: "pnpm gate --lane depcruise lists each import that crosses a boundary.",
  hygiene: "pnpm gate --lane hygiene lists each hygiene break.",
  osv: "pnpm gate --lane osv lists each vulnerable package; upgrade it, or add an ignoreUntil with a reason to osv-scanner.toml.",
};

/** The next steps for a failed run: output hints first, then a line for each failed lane no output hint covered. */
export function nextSteps(output, failedLaneIds) {
  const steps = new Set();
  for (const line of output.split("\n")) {
    for (const [pattern, hint] of outputHints) {
      const match = pattern.exec(line);
      if (match) {
        steps.add(hint(match));
        break;
      }
    }
  }
  if (steps.size === 0) for (const id of failedLaneIds) steps.add(laneHints[id] ?? `${id} failed: the output above names the file and the rule; pnpm gate --lane ${id} reruns just this lane.`);
  return [...steps];
}
