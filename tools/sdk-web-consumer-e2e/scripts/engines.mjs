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

/** The issue that explains why this engine fails this agreement case, so the run reports it as skipped instead of red. */
export function knownFailure(browserName, scenario) {
  return knownFailures[browserName]?.find(({ prefix }) => scenario.startsWith(prefix))?.issue;
}
