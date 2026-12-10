import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { installAgreementProbe, sampleAgreement } from "../../../scripts/web-proof/agreement.mjs";

// Chrome's desktop default: no sound until the person has touched the page. The other proofs launch Chromium with autoplay
// allowed, so they never see the refusal a person who rejoins without a click sees.
const desktopAutoplayPolicy = "--autoplay-policy=document-user-activation-required";
const deadlineMs = 20_000;

/**
 * A listener whose page joined without a gesture gets the "Sound is off" notice, and one real click on "Turn sound on" makes the
 * speaker audible. Playwright's evaluate counts as a user gesture in every engine, so until that click the listener's page is driven
 * only by an init script that joins and reports back through a binding.
 */
export async function proveBlockedAutoplayRecovers(browserType, baseURL, { invoke, waitForState }) {
  const browser = await browserType.launch({ headless: true, args: [desktopAutoplayPolicy] });
  try {
    const speakerContext = await browser.newContext({ permissions: ["camera", "microphone"] });
    const speaker = await speakerContext.newPage();
    await speaker.goto(`${baseURL}/?fixtureUser=autoplayspeaker`);
    await speaker.waitForFunction(() => Boolean(window.__chalk));
    await speaker.mouse.click(5, 5);
    await invoke(speaker, "join");
    await waitForState(speaker, "live");

    const reports = [];
    const listenerContext = await browser.newContext({ permissions: ["camera", "microphone"] });
    await listenerContext.exposeBinding("__autoplayReport", (_source, report) => void reports.push(report));
    await listenerContext.addInitScript(installAgreementProbe);
    await listenerContext.addInitScript(joinAndReport);
    const listener = await listenerContext.newPage();
    await listener.goto(`${baseURL}/?fixtureUser=autoplaylistener`);

    const refused = await nextReport(reports, (report) => report.state === "live" && report.blocked && report.button);
    assert.equal(
      reports.some((report) => report.activated),
      false,
      "The listener's page was activated before its click, so the browser never refused its sound",
    );
    await listener.mouse.click(refused.button.x, refused.button.y);
    await nextReport(reports, (report) => report.blocked === false && !report.button);

    const speakerId = (await speaker.evaluate(sampleAgreement)).self;
    await expectAudible(listener, speakerId);
    await invoke(listener, "leave");
    await invoke(speaker, "leave");
    process.stdout.write("[autoplay] blocked sound came back after Turn sound on: passed\n");
  } finally {
    await browser.close();
  }
}

async function nextReport(reports, matches) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const error = reports.find((report) => report.error);
    if (error) throw new Error(`Listener join failed: ${error.error}`);
    const found = reports.findLast(matches);
    if (found) return found;
    await wait(100);
  }
  throw new Error(`Listener never reached the expected sound state; last report ${JSON.stringify(reports.at(-1))}`);
}

async function expectAudible(listener, speakerId) {
  const deadline = Date.now() + deadlineMs;
  let received;
  while (Date.now() < deadline) {
    received = (await listener.evaluate(sampleAgreement)).received.find((participant) => participant.id === speakerId);
    if (received?.energy > 0.00001) return;
    await wait(250);
  }
  throw new Error(`The listener still could not hear the speaker after Turn sound on: ${JSON.stringify(received)}`);
}

// Runs in the listener's page from an init script, so nothing Playwright evaluates there counts as a gesture.
function joinAndReport() {
  const report = () => {
    const snapshot = window.__chalk.agreementSnapshot();
    const button = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent.trim() === "Turn sound on");
    const box = button?.getBoundingClientRect();
    window.__autoplayReport({
      state: snapshot.connection.status,
      blocked: snapshot.media.audioPlayback.blocked,
      activated: navigator.userActivation?.hasBeenActive ?? false,
      button: box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null,
    });
  };
  const ready = setInterval(() => {
    if (!window.__chalk) return;
    clearInterval(ready);
    window.__chalk.join().catch((error) => window.__autoplayReport({ error: String(error) }));
    setInterval(report, 200);
  }, 50);
}
