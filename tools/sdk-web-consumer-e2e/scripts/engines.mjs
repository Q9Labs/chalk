// How each engine launches for the packed consumer, and the agreement cases an engine is known to fail.

export const launchOptions = {
  // Autoplay is allowed so the fixture's tone runs before any click; autoplay.mjs proves the refused case.
  chromium: { args: ["--autoplay-policy=no-user-gesture-required"] },
  // Gecko's fake camera and microphone with no prompt, sound before a click, and real host addresses: a Linux runner cannot
  // resolve the .local names Firefox otherwise gives them. On Linux it also needs scripts/prod-proof/null-audio-sink.
  firefox: { firefoxUserPrefs: { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true, "media.autoplay.default": 0, "media.peerconnection.ice.obfuscate_host_addresses": false } },
};

const knownFailures = {
  firefox: [{ prefix: "OS microphone", issue: "https://github.com/Q9Labs/chalk/issues/1977" }],
};

/**
 * Whether to skip an agreement case. CHALK_AGREEMENT_CASE runs only the cases it names, known engine failures included; otherwise
 * a case this engine is known to fail is skipped aloud with its issue, instead of turning the run red.
 */
export function skipScenario(browserName, scenario, filter = process.env.CHALK_AGREEMENT_CASE) {
  if (filter) return !scenario.includes(filter);
  const issue = knownFailures[browserName]?.find(({ prefix }) => scenario.startsWith(prefix))?.issue;
  if (issue) process.stdout.write(`[agreement] ${scenario}: skipped, known engine failure ${issue}\n`);
  return Boolean(issue);
}
