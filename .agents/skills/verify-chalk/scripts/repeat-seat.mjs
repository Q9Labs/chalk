#!/usr/bin/env node
// Proves that asking twice for one seat leaves the first answer usable, and that a person whose seat is gone gets a new one quickly
// although their socket reports the wrong close code, as iOS does. The host app here is this script: it admits people with the backend
// API and hands the answer to a page that runs the client SDK.
//
//   node .agents/skills/verify-chalk/scripts/repeat-seat.mjs <run-id> [--web <origin>]
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runJourney } from "./journey.mjs";
import { incomingAudioLevel } from "../../../../scripts/web-proof/media.mjs";

const recoversWithinMs = 5000;
const sdk = `/@fs${resolve("sdks/typescript/client/dist/effect.js")}`;

/** Sync closes a seat that is gone with 1008. iOS often tells the page 1001. */
const iosCloseCodes = `(() => {
  const Native = window.WebSocket;
  window.refusedSockets = 0;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      super.addEventListener("close", (event) => { if (event.code === 1008) window.refusedSockets += 1; });
    }
    addEventListener(type, listener, options) {
      if (type !== "close") return super.addEventListener(type, listener, options);
      super.addEventListener(type, (event) => listener.call(this, event.code === 1008 ? new CloseEvent("close", { code: 1001 }) : event), options);
    }
  };
})();`;

/** Joins with `grants[0]` and answers every later request for access with the next one. */
async function joinWith({ sdk, grants, baseUrl, syncUrl, space }) {
  const { createSpaceClientForPlatform } = await import(/* @vite-ignore */ sdk);
  const asked = [];
  window.askedForAccess = asked;
  const getAccess = async ({ reason }) => {
    asked.push(reason);
    return grants[Math.min(asked.length, grants.length) - 1];
  };
  const client = createSpaceClientForPlatform({ space, getAccess, baseUrl }, { syncUrl });
  window.seatClient = client;
  const started = performance.now();
  try {
    await client.join({ microphone: false, camera: false });
  } catch (error) {
    return { ms: Math.round(performance.now() - started), asked, status: "failed", error: String(error?.code ?? error?.message ?? error) };
  }
  return { ms: Math.round(performance.now() - started), asked, status: client.getSnapshot().connection.status };
}

await runJourney("repeat-seat", async ({ seed, web, step, person, startCall, control, system }) => {
  const host = await person("Teacher", 1);
  let room;
  let slug;
  let syncUrl;
  host.page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname.endsWith("/v1/sync")) syncUrl = socket.url().split("?")[0];
  });
  await step("the teacher starts a call and turns the microphone on", async () => {
    const { tenantId, spaceId } = await startCall(host);
    const { episodes } = await system("GET", `/v1/tenants/${tenantId}/spaces/${spaceId}/episodes`);
    room = `/v1/tenants/${tenantId}/spaces/${spaceId}/episodes/${episodes.find((episode) => episode.status === "active").id}/participants`;
    ({ slug } = await system("GET", `/v1/tenants/${tenantId}/spaces/${spaceId}`));
    await control(host, "Unmute microphone");
  });

  /** One person's admission as a host app asks for it. Repeating it with the same id and key is the same person asking again. */
  const seat = (name) => {
    const participantId = randomUUID();
    const ask = async () => {
      const response = await fetch(new URL(room, web), {
        method: "POST",
        headers: { Authorization: `Bearer ${seed.systemToken}`, "Content-Type": "application/json", "Idempotency-Key": participantId, "X-Chalk-Media-Providers": "chalk_sfu" },
        body: JSON.stringify({ participant_id: participantId, name, role: "collaborator" }),
      });
      if (!response.ok) throw new Error(`admitting ${name} answered HTTP ${response.status}: ${(await response.json()).error?.code}`);
      return (await response.json()).access;
    };
    return ask;
  };
  const join = async (who, grants) => {
    await who.page.goto(new URL("/space/", web).href);
    return who.page.evaluate(joinWith, { sdk, grants, baseUrl: new URL(web).origin, syncUrl, space: slug });
  };
  const hearsTeacher = (who) => who.page.waitForFunction(incomingAudioLevel, undefined, { timeout: 10_000, polling: 100 });

  for (const gapMs of [0, 200, 2000]) {
    for (const used of ["first", "second"]) {
      const name = `Student-${gapMs}-${used}`;
      await step(`asked twice ${gapMs} ms apart, the ${used} answer connects`, async () => {
        const ask = seat(name);
        const [first, second] = await Promise.all([ask(), delay(gapMs).then(() => ask())]);
        const student = await person(name, 2, { record: false });
        const joined = await join(student, [used === "first" ? first : second]);
        if (joined.status !== "live" || joined.asked.length !== 1) throw new Error(`not in on the answer it held: ${JSON.stringify(joined)}`);
        await hearsTeacher(student);
        await student.page.evaluate(() => window.seatClient.leave());
        return joined;
      });
    }
  }

  await step("a person whose seat is gone is in within 5 seconds although the socket reports 1001", async () => {
    const ask = seat("Phone");
    const dead = await ask();
    const { subject, media } = dead;
    const cancelled = await fetch(new URL(`${room}/${subject.participant_id}/cancel-join`, web), { method: "POST", headers: { Authorization: `Bearer ${media.token}` } });
    if (!cancelled.ok || !(await cancelled.json()).cancelled) throw new Error(`cancelling the seat answered HTTP ${cancelled.status}`);
    const live = await ask();
    const phone = await person("Phone", 2, { record: false, initScript: iosCloseCodes });
    // Media would report the dead seat first and hide what the socket does, so it waits, as it can on a phone.
    await phone.page.route("**/signal", async (route) => {
      await phone.page.waitForFunction(() => window.askedForAccess.length > 1, undefined, { timeout: 30_000 }).catch(() => undefined);
      await route.continue().catch(() => undefined);
    });
    const joined = { ...(await join(phone, [dead, live])), refusedSockets: await phone.page.evaluate(() => window.refusedSockets) };
    if (joined.status !== "live" || joined.ms > recoversWithinMs) throw new Error(`did not recover: ${JSON.stringify(joined)}`);
    await hearsTeacher(phone);
    return joined;
  });
});
