import { setTimeout as wait } from "node:timers/promises";
import { installAgreementProbe, sampleAgreement } from "../../../scripts/web-proof/agreement.mjs";

// Chrome's desktop default: no sound until the person has touched the page. The other proofs launch Chromium with autoplay
// allowed, so they never see the refusal a person who rejoins without a click sees.
const desktopAutoplayPolicy = "--autoplay-policy=document-user-activation-required";
const deadlineMs = 20_000;
const reportPrefix = "[autoplay-report] ";

/**
 * A listener whose page joined without a gesture gets the "Sound is off" notice, and one real click on "Turn sound on" makes the
 * speaker audible. Playwright's evaluate counts as a user gesture in every engine, and so can the reply to an exposed binding, so until
 * that click the listener's page is driven only by an init script that joins and reports on the console, which answers nothing back.
 */
export async function proveBlockedAutoplayRecovers(browserType, baseURL, { invoke, waitForState }) {
  // Only the listener is under test. The speaker's microphone is the fixture's oscillator, which on the Windows runner stayed
  // silent under the desktop policy (the listener's track never received a packet), so the speaker runs with autoplay allowed.
  const speakerBrowser = await browserType.launch({ headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
  const browser = await browserType.launch({ headless: true, args: [desktopAutoplayPolicy] });
  try {
    const speakerContext = await speakerBrowser.newContext({ permissions: ["camera", "microphone"] });
    const speaker = await speakerContext.newPage();
    await speaker.goto(`${baseURL}/?fixtureUser=autoplayspeaker`);
    await speaker.waitForFunction(() => Boolean(window.__chalk));
    await invoke(speaker, "join");
    await waitForState(speaker, "live");

    const reports = [];
    const listenerContext = await browser.newContext({ permissions: ["camera", "microphone"] });
    await listenerContext.addInitScript(installAgreementProbe);
    await listenerContext.addInitScript(joinAndReport);
    const listener = await listenerContext.newPage();
    listener.on("console", (message) => {
      if (message.text().startsWith(reportPrefix)) reports.push(JSON.parse(message.text().slice(reportPrefix.length)));
    });
    await listener.goto(`${baseURL}/?fixtureUser=autoplaylistener`);

    const refused = await nextReport(
      reports,
      (report) => report.state === "live" && report.blocked && report.button,
      (report) => report.activated,
    );
    await listener.mouse.click(refused.button.x, refused.button.y);
    await nextReport(reports, (report) => report.blocked === false && !report.button);

    const speakerId = (await speaker.evaluate(sampleAgreement)).self;
    await expectAudible(listener, speaker, speakerId);
    await invoke(listener, "leave");
    await invoke(speaker, "leave");
    process.stdout.write("[autoplay] blocked sound came back after Turn sound on: passed\n");
  } finally {
    await Promise.all([browser.close(), speakerBrowser.close()]);
  }
}

/** The latest report that matches, failing at once on a join error or on a report that is `forbidden` (the page activated before its click). */
async function nextReport(reports, matches, forbidden = () => false) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    refuseBadReport(reports, forbidden);
    const found = reports.findLast(matches);
    if (found) return found;
    await wait(100);
  }
  throw new Error(`Listener never reached the expected sound state; last report ${JSON.stringify(reports.at(-1))}`);
}

function refuseBadReport(reports, forbidden) {
  const failed = reports.find((report) => report.error);
  if (failed) throw new Error(`Listener join failed: ${failed.error}`);
  const early = reports.find(forbidden);
  if (early) throw new Error(`The listener's page was activated before its click, so its sound was never refused: ${JSON.stringify(early)}`);
}

async function expectAudible(listener, speaker, speakerId) {
  const deadline = Date.now() + deadlineMs;
  let sample;
  while (Date.now() < deadline) {
    sample = await listener.evaluate(sampleAgreement);
    if (sample.received.find((participant) => participant.id === speakerId)?.energy > 0.00001) return;
    await wait(250);
  }
  // Both sides, so a silent speaker, an unsubscribed listener and a player that never resumed read differently.
  const sent = await speaker.evaluate(sampleAgreement);
  const seen = sample.participants.find((participant) => participant.id === speakerId);
  const heard = sample.received.find((participant) => participant.id === speakerId);
  throw new Error(`The listener still could not hear the speaker after Turn sound on: ${JSON.stringify({ heard, seen, speakerLocal: sent.local })}`);
}

// Runs in the listener's page from an init script, so nothing Playwright evaluates there counts as a gesture.
function joinAndReport() {
  const send = (value) => console.log(`[autoplay-report] ${JSON.stringify(value)}`);
  const report = () => {
    const snapshot = window.__chalk.agreementSnapshot();
    const button = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent.trim() === "Turn sound on");
    const box = button?.getBoundingClientRect();
    send({
      state: snapshot.connection.status,
      blocked: snapshot.media.audioPlayback.blocked,
      activated: navigator.userActivation?.hasBeenActive ?? false,
      button: box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null,
    });
  };
  const ready = setInterval(() => {
    if (!window.__chalk) return;
    clearInterval(ready);
    window.__chalk.join().catch((error) => send({ error: String(error) }));
    setInterval(report, 200);
  }, 50);
}
