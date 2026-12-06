#!/usr/bin/env node
// Proves sound-aware entry in real Chromium: a blocked reload returns to one Join click,
// an autoplay-capable returning visitor still enters directly, and a later playback refusal is resumed from its toast.
import { runJourney } from "./journey.mjs";
import { incomingAudioLevel } from "../../../../scripts/web-proof/media.mjs";

const strictPolicy = "document-user-activation-required";
const tile = (name) => `Video tile for ${name}`;
const stage = { name: "Space stage", exact: true };

const instrumentation = `(() => {
  window.__autoplayContexts = [];
  const NativeAudioContext = window.AudioContext;
  if (NativeAudioContext) {
    window.AudioContext = class extends NativeAudioContext {
      constructor(...args) {
        super(...args);
        window.__autoplayContexts.push(this);
        console.info("autoplay-entry-proof audio-context " + JSON.stringify({ state: this.state, activation: navigator.userActivation?.hasBeenActive ?? null }));
      }
    };
  }
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (window.__autoplayBlockPlayback && !navigator.userActivation?.isActive) {
      return Promise.reject(new DOMException("play() failed because the user didn't interact with the document first.", "NotAllowedError"));
    }
    return play.apply(this, args);
  };
})();`;

const rememberedName = (name) => `(() => {
  localStorage.setItem("chalk.display-name", ${JSON.stringify(name)});
})()`;

async function playbackEvidence(page) {
  return page.evaluate(() => {
    const audio = [...(window.__agreementAudio ?? [])].filter((element) => element.srcObject && element.dataset.participantId).at(-1);
    const contexts = (window.__autoplayContexts ?? []).filter((context) => context.state !== "closed");
    return {
      audioElements: (window.__agreementAudio ?? []).filter((element) => element.srcObject && element.dataset.participantId).length,
      paused: audio?.paused ?? null,
      audioMuted: audio?.muted ?? null,
      contexts: contexts.map((context) => context.state),
      runningContext: contexts.some((context) => context.state === "running"),
      activation: navigator.userActivation?.hasBeenActive ?? null,
      lobby: Boolean(document.querySelector("#join-display-name")),
    };
  });
}

async function waitForPlayback(page, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let evidence = await playbackEvidence(page);
  if (evidence.paused === false && evidence.runningContext) return { ...evidence, waitedMs: null };
  while (Date.now() < deadline) {
    if (evidence.paused === false && evidence.runningContext) return { ...evidence, waitedMs: null };
    await page.waitForTimeout(25);
    evidence = await playbackEvidence(page);
  }
  if (evidence.paused === false && evidence.runningContext) return { ...evidence, waitedMs: null };
  throw new Error(`${label}: audio element or AudioContext did not run: ${JSON.stringify(evidence)}`);
}

async function waitForAudibleTone(page, label) {
  const deadline = Date.now() + 15_000;
  let level = 0;
  while (Date.now() < deadline) {
    level = await page.evaluate(incomingAudioLevel);
    if (level > 0) return level;
    await page.waitForTimeout(150);
  }
  throw new Error(`${label}: remote audio level stayed ${level}`);
}

async function waitForControl(page, name) {
  await page.getByRole("region", stage).hover();
  await page.getByRole("button", { name, exact: true }).waitFor({ timeout: 10_000 });
}

async function assertNoLobby(page, label) {
  if (
    await page
      .locator("#join-display-name")
      .isVisible()
      .catch(() => false)
  )
    throw new Error(`${label}: the lobby was shown`);
}

await runJourney("autoplay-entry", async ({ step, person, startCall, control, shot, system }) => {
  const host = await person("AutoplayHost", 1, { permission: "granted" });
  const strict = await person("StrictGuest", 2, { permission: "granted", autoplayPolicy: strictPolicy, initScript: instrumentation });
  const allowed = await person("AllowedGuest", 3, { permission: "granted", initScript: `${instrumentation}\n${rememberedName("AllowedGuest")}` });
  const webkitListener = await person("WebKitListener", 4, { engine: "webkit", permission: "granted" });
  let link;
  let ids;

  await step("the host starts a call and publishes tone audio", async () => {
    const call = await startCall(host);
    link = call.link;
    ids = call;
    await control(host, "Unmute microphone");
    await host.page.getByRole("button", { name: "Mute microphone", exact: true }).waitFor({ timeout: 15_000 });
  });

  await step("criterion 5: a first-time visitor still gets the normal lobby and joins with one click", async () => {
    await strict.page.goto(link);
    await strict.page.getByLabel("Your name", { exact: true }).waitFor({ timeout: 15_000 });
    await strict.page.getByLabel("Your name", { exact: true }).fill(strict.name);
    await strict.page.getByRole("button", { name: "Join call", exact: true }).click();
    await strict.page.getByRole("button", { name: tile(strict.name), exact: true }).waitFor({ timeout: 60_000 });
    await waitForPlayback(strict.page, 15_000, "first-time join");
    return { audioLevel: await waitForAudibleTone(strict.page, "first-time join") };
  });

  await step("criterion 4 setup: the strict visitor turns both devices on, then mutes only the microphone", async () => {
    await control(strict, "Unmute microphone");
    await strict.page.getByRole("button", { name: "Mute microphone", exact: true }).waitFor({ timeout: 10_000 });
    await control(strict, "Turn on camera");
    await strict.page.getByRole("button", { name: "Turn off camera", exact: true }).waitFor({ timeout: 10_000 });
    await control(strict, "Mute microphone");
    await strict.page.getByRole("button", { name: "Unmute microphone", exact: true }).waitFor({ timeout: 10_000 });
  });

  await step("criterion 2: a reload with blocked autoplay shows the lobby and Join resumes the same admission with sound within one second", async () => {
    await system("PATCH", `/v1/tenants/${ids.tenantId}/spaces/${ids.spaceId}`, { admission_policy: { mode: "knock" } });
    // A reload inside the click's transient activation window is still a gestured entry in Chromium.
    await strict.page.waitForFunction(() => navigator.userActivation?.isActive === false, undefined, { timeout: 10_000 });
    const contextConstructed = strict.page.waitForEvent("console", { predicate: (message) => message.text().includes("autoplay-entry-proof audio-context"), timeout: 15_000 }).catch(() => undefined);
    await strict.page.reload();
    await Promise.race([contextConstructed, strict.page.waitForTimeout(1_500)]);
    await strict.page.getByLabel("Your name", { exact: true }).waitFor({ timeout: 15_000 });
    await strict.page.reload();
    await strict.page.getByLabel("Your name", { exact: true }).waitFor({ timeout: 15_000 });
    if (
      await strict.page
        .getByRole("button", { name: tile(strict.name), exact: true })
        .isVisible()
        .catch(() => false)
    )
      throw new Error("blocked reload auto-entered the call");
    await shot(strict, "criterion-2-blocked-reload-lobby");
    const join = strict.page.getByRole("button", { name: "Join call", exact: true });
    await join.waitFor({ timeout: 10_000 });
    const clickedAt = Date.now();
    await join.click();
    const playback = await waitForPlayback(strict.page, 1_000, "blocked reload one-click join");
    playback.waitedMs = Date.now() - clickedAt;
    await strict.page.getByRole("button", { name: tile(strict.name), exact: true }).waitFor({ timeout: 60_000 });
    if (
      await strict.page
        .getByText(/^Asking to join/)
        .isVisible()
        .catch(() => false)
    )
      throw new Error("reload Join created a fresh admission request instead of resuming the reloaded one");
    await system("PATCH", `/v1/tenants/${ids.tenantId}/spaces/${ids.spaceId}`, { admission_policy: { mode: "open" } });
    return { ...playback, audioLevel: await waitForAudibleTone(strict.page, "blocked reload") };
  });

  await step("criterion 2: a listen-only WebKit reload hears sound after one Join click", async () => {
    await webkitListener.page.goto(link);
    await webkitListener.page.getByLabel("Your name", { exact: true }).fill(webkitListener.name);
    await webkitListener.page.getByRole("button", { name: "Join call", exact: true }).click();
    await webkitListener.page.getByRole("button", { name: tile(webkitListener.name), exact: true }).waitFor({ timeout: 60_000 });
    await webkitListener.page.reload();
    await webkitListener.page.getByLabel("Your name", { exact: true }).waitFor({ timeout: 15_000 });
    await webkitListener.page.getByRole("button", { name: "Join call", exact: true }).click();
    await webkitListener.page.getByRole("button", { name: tile(webkitListener.name), exact: true }).waitFor({ timeout: 60_000 });
    if (
      await webkitListener.page
        .getByText(/^Asking to join/)
        .isVisible()
        .catch(() => false)
    )
      throw new Error("WebKit reload Join created a fresh admission request instead of resuming the reloaded one");
    const audio = await webkitListener.page.evaluate(() => {
      const element = [...(window.__agreementAudio ?? [])].filter((candidate) => candidate.srcObject && candidate.dataset.participantId).at(-1);
      return { paused: element?.paused ?? null, elements: (window.__agreementAudio ?? []).filter((candidate) => candidate.srcObject && candidate.dataset.participantId).length };
    });
    if (audio.paused !== false) throw new Error(`WebKit listen-only reload audio element did not play: ${JSON.stringify(audio)}`);
    return { ...audio, audioLevel: await waitForAudibleTone(webkitListener.page, "WebKit listen-only reload") };
  });

  await step("criterion 4: reload recovery keeps the muted microphone muted and the live camera live", async () => {
    await waitForControl(strict.page, "Unmute microphone");
    await waitForControl(strict.page, "Turn off camera");
    await shot(strict, "criterion-4-media-unchanged-after-reload");
  });

  await step("criterion 3: a mid-call playback refusal shows one toast action that resumes sound without lobby or reload", async () => {
    const url = strict.page.url();
    await control(host, "Mute microphone");
    await strict.page.waitForFunction(() => [...(window.__agreementAudio ?? [])].every((element) => !element.dataset.participantId || !element.srcObject), undefined, { timeout: 10_000 });
    await strict.page.evaluate(() => {
      window.__autoplayBlockPlayback = true;
    });
    await control(host, "Unmute microphone");
    const toast = strict.page.locator('[data-part="toast"]').filter({ hasText: "Sound is off" });
    const toastVisible = await toast.waitFor({ timeout: 15_000 }).then(
      () => true,
      () => false,
    );
    if (!toastVisible) throw new Error("mid-call playback refusal did not show the sound toast: " + JSON.stringify(await playbackEvidence(strict.page)));
    await shot(strict, "criterion-3-mid-call-toast");
    if (
      await strict.page
        .locator("#join-display-name")
        .isVisible()
        .catch(() => false)
    )
      throw new Error("mid-call block opened the lobby");
    await toast.getByRole("button", { name: "Turn sound on", exact: true }).click();
    await toast.waitFor({ state: "detached", timeout: 10_000 });
    await waitForPlayback(strict.page, 10_000, "toast resume");
    if (strict.page.url() !== url) throw new Error("mid-call recovery changed the page URL");
    await strict.page.getByRole("button", { name: tile(strict.name), exact: true }).waitFor({ timeout: 10_000 });
    return { audioLevel: await waitForAudibleTone(strict.page, "toast resume") };
  });

  await step("criterion 1: a returning visitor whose browser allows autoplay enters directly and hears the call", async () => {
    await allowed.page.goto(link);
    await allowed.page.getByRole("button", { name: tile(allowed.name), exact: true }).waitFor({ timeout: 60_000 });
    await assertNoLobby(allowed.page, "autoplay-capable returning visitor");
    await waitForPlayback(allowed.page, 15_000, "autoplay-capable returning visitor");
    return { audioLevel: await waitForAudibleTone(allowed.page, "autoplay-capable returning visitor") };
  });

  await step("criterion 1: an autoplay-capable reload resumes directly without the lobby", async () => {
    await allowed.page.reload();
    await allowed.page.getByRole("button", { name: tile(allowed.name), exact: true }).waitFor({ timeout: 60_000 });
    await assertNoLobby(allowed.page, "autoplay-capable reload");
    await waitForPlayback(allowed.page, 15_000, "autoplay-capable reload");
    return { audioLevel: await waitForAudibleTone(allowed.page, "autoplay-capable reload") };
  });
});
