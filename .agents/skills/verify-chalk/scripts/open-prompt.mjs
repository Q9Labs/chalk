#!/usr/bin/env node
// Proves that a join never waits for the browser's microphone and camera prompt. Safari, Firefox and a rejoining Chrome ask again at the
// join even after the preview was allowed, and people leave that prompt open for a minute or more.
//
//   node .agents/skills/verify-chalk/scripts/open-prompt.mjs <run-id> [--web <origin>] [--open-seconds 90]
import { runJourney } from "./journey.mjs";
import { incomingAudioLevel } from "../../../../scripts/web-proof/media.mjs";

const flag = process.argv.indexOf("--open-seconds");
const openMs = (flag > 0 ? Number(process.argv[flag + 1]) : 90) * 1000;
const hearsClassWithinMs = 5000;
const heardWithinMs = 3000;
const tile = (name) => ({ name: `Video tile for ${name}`, exact: true });

/** While `devicePrompt` is "prompt", a capture waits for `answerPrompt` the way it waits for a person. "denied" refuses every later capture too. */
const heldPrompt = `(() => {
  const devices = navigator.mediaDevices;
  const capture = devices.getUserMedia.bind(devices);
  const query = navigator.permissions.query.bind(navigator.permissions);
  const waiting = [];
  window.capturedTracks = [];
  window.devicePrompt = "granted";
  devices.getUserMedia = async (constraints) => {
    if (window.devicePrompt === "prompt") await new Promise((resolve) => waiting.push(resolve));
    if (window.devicePrompt === "denied") throw new DOMException("Permission denied", "NotAllowedError");
    const stream = await capture(constraints);
    window.capturedTracks.push(...stream.getTracks());
    return stream;
  };
  navigator.permissions.query = async (descriptor) => {
    if (descriptor.name !== "camera" && descriptor.name !== "microphone") return query(descriptor);
    const status = new EventTarget();
    Object.defineProperty(status, "state", { get: () => window.devicePrompt });
    window.addEventListener("prompt-answered", () => status.dispatchEvent(new Event("change")));
    return status;
  };
  window.answerPrompt = (answer) => {
    window.devicePrompt = answer;
    for (const resolve of waiting.splice(0)) resolve();
    window.dispatchEvent(new Event("prompt-answered"));
  };
  // Until the next tap, sound starts neither by itself nor when asked to.
  window.refuseSound = () => {
    const { play } = HTMLMediaElement.prototype;
    const autoplay = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "autoplay");
    let tapped = false;
    document.addEventListener("pointerdown", () => (tapped = true), { capture: true });
    Object.defineProperty(HTMLMediaElement.prototype, "autoplay", {
      ...autoplay,
      set(value) {
        autoplay.set.call(this, value && tapped);
      },
    });
    HTMLMediaElement.prototype.play = function () {
      if (tapped) return play.call(this);
      return Promise.reject(new DOMException("The page has no user activation", "NotAllowedError"));
    };
  };
})();`;

/** Another person's sound arrives and an element on the page plays it. */
const hears = async (page) => (await page.evaluate(incomingAudioLevel)) > 0 && (await page.evaluate(() => [...(window.__agreementAudio ?? [])].some((audio) => audio.srcObject && !audio.paused)));

async function hearsWithin(page, since, limitMs, who) {
  while (Date.now() - since < limitMs + 30_000) {
    if (await hears(page)) {
      const heardAfterMs = Date.now() - since;
      if (heardAfterMs > limitMs) throw new Error(`${who} heard the other side after ${heardAfterMs} ms, more than ${limitMs} ms`);
      return heardAfterMs;
    }
    await page.waitForTimeout(50);
  }
  throw new Error(`${who} heard nothing in ${limitMs + 30_000} ms`);
}

await runJourney("open-prompt", async ({ step, person, startCall, control, leave, shot }) => {
  const teacher = await person("Teacher", 1, { permission: "granted" });
  let link;

  /** Turns both devices on in the lobby, then joins with the browser asking again. */
  const joinWithOpenPrompt = async (student) => {
    const { page } = student;
    await page.goto(link);
    await page.getByLabel("Your name", { exact: true }).fill(student.name);
    await page.getByRole("button", { name: "Turn on microphone", exact: true }).click();
    await page.getByRole("button", { name: "Turn on camera", exact: true }).click();
    await page.getByRole("button", { name: "Turn off camera", exact: true }).waitFor();
    await page.evaluate(() => (window.devicePrompt = "prompt"));
    await page.getByRole("button", { name: "Join call", exact: true }).click();
    return Date.now();
  };
  const student = (name, fixture) => person(name, fixture, { permission: "granted", initScript: heldPrompt });
  const answer = (who, given) => who.page.evaluate((value) => window.answerPrompt(value), given);
  const stillHere = (who) => who.page.getByRole("button", tile("Teacher")).waitFor({ timeout: 2000 });

  await step("the teacher starts a class and speaks", async () => {
    ({ link } = await startCall(teacher));
    await control(teacher, "Unmute microphone");
    await teacher.page.getByRole("button", { name: "Mute microphone", exact: true }).waitFor({ timeout: 15_000 });
  });

  const allows = await student("Allows", 2);
  await step(`a student whose browser is still asking hears the class within ${hearsClassWithinMs / 1000} s`, async () => {
    const joinedAt = await joinWithOpenPrompt(allows);
    const early = allows.page.waitForTimeout(hearsClassWithinMs).then(() => shot(allows, "prompt-open-5s"));
    const heardAfterMs = await hearsWithin(allows.page, joinedAt, hearsClassWithinMs, "The student").finally(() => early);
    await allows.page.waitForTimeout(Math.max(0, joinedAt + openMs - Date.now()));
    await stillHere(allows);
    await shot(allows, "prompt-open-end");
    return { heardAfterMs, promptOpenMs: Date.now() - joinedAt };
  });

  await step(`the class hears them within ${heardWithinMs / 1000} s of Allow`, async () => {
    const allowedAt = Date.now();
    await answer(allows, "granted");
    const heardAfterMs = await hearsWithin(teacher.page, allowedAt, heardWithinMs, "The teacher");
    for (const name of ["Mute microphone", "Turn off camera"]) await allows.page.getByRole("button", { name, exact: true }).waitFor({ timeout: 10_000 });
    await shot(allows, "allowed");
    await shot(teacher, "hears-student");
    await leave(allows);
    return { heardAfterMs };
  });

  const blocks = await student("Blocks", 3);
  await step("a student who blocks the prompt stays in the call and is told how to turn the devices on", async () => {
    const joinedAt = await joinWithOpenPrompt(blocks);
    await hearsWithin(blocks.page, joinedAt, hearsClassWithinMs, "The student");
    await answer(blocks, "denied");
    await blocks.page.getByRole("button", { name: "Unmute microphone", exact: true }).waitFor({ timeout: 10_000 });
    await stillHere(blocks);
    await blocks.page.waitForTimeout(1000);
    await shot(blocks, "blocked");
  });

  const leaves = await student("Leaves", 4);
  await step("a student who leaves with the prompt open never has the devices on", async () => {
    const joinedAt = await joinWithOpenPrompt(leaves);
    await hearsWithin(leaves.page, joinedAt, hearsClassWithinMs, "The student");
    const before = await leaves.page.evaluate(() => window.capturedTracks.length);
    await leave(leaves);
    await answer(leaves, "granted");
    await leaves.page.waitForFunction((count) => window.capturedTracks.length > count, before, { timeout: 5000 });
    await leaves.page.waitForTimeout(500);
    const live = await leaves.page.evaluate((count) => window.capturedTracks.slice(count).filter((track) => track.readyState === "live").length, before);
    if (live > 0) throw new Error(`${live} tracks stayed live after the student left`);
  });

  const silent = await student("Silent", 5);
  await step("a browser that also refuses sound shows the tap that turns it on, over the open prompt", async () => {
    await joinWithOpenPrompt(silent);
    await silent.page.evaluate(() => window.refuseSound());
    const toast = silent.page.locator("[data-part=toast]").filter({ hasText: "Sound is off" });
    await toast.waitFor({ timeout: 15_000 });
    if (await hears(silent.page)) throw new Error("sound played before the tap");
    await shot(silent, "sound-refused");
    await toast.getByRole("button").first().click();
    await toast.waitFor({ state: "detached", timeout: 10_000 });
    return { heardAfterTapMs: await hearsWithin(silent.page, Date.now(), hearsClassWithinMs, "The student") };
  });

  for (const who of [blocks, silent, teacher]) await step(`${who.name} leaves`, () => leave(who));
});
