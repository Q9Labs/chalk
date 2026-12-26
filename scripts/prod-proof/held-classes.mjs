// Lane 1 only, never committed. Live classes without media, every person in a page of their own (ONE_PAGE=1: all in one page, as Part A
// had them). Notes every socket: when it was made, opened, what came first, when and how it closed, and every change of a client's state.
import { createRequire } from "node:module";
import { access, writeFile } from "node:fs/promises";
import { engineType } from "./browser-engines.mjs";
import { createEpisode, createSpace } from "./proofs.mjs";
import { serverSdk } from "./sdk-bundle.mjs";
import { mediaProviders } from "./runtime.mjs";
import { rest, tally, work } from "./busy.mjs";
const { build } = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url))("esbuild");
const classes = Number(process.env.CLASSES ?? 5), people = Number(process.env.PEOPLE ?? 3), strokes = Number(process.env.STROKES ?? 100);
const out = process.env.CLASSES_OUT, stop = process.env.CLASSES_STOP, onePage = process.env.ONE_PAGE === "1", busy = process.env.BUSY > 0;
export const stroke = () => ({ x: 120, y: 360, width: 190, height: 24, angle: 0, strokeColor: "#1f7ad6", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 7, link: null, locked: false, boundElements: null, updated: 1, pressures: [], simulatePressure: true, lastCommittedPoint: null });

const watchSockets = () => {
  window.seen = [];
  window.clients = {};
  const Native = window.WebSocket;
  let made = 0;
  window.WebSocket = class extends Native {
    constructor(url, protocols) {
      super(url, protocols);
      if (new URL(url).pathname === "/v1/sync") window.lastSync = this;
      const id = ++made, kind = new URL(url).pathname, note = (what, more) => window.seen.push({ t: Date.now(), id, kind, what, ...more });
      let frames = 0;
      note("dial");
      this.addEventListener("open", () => note("open"));
      this.addEventListener("close", (event) => { note("close", { code: event.code, reason: event.reason }); if (event.code === 1012 && event.reason === "server draining") window.moved_?.(); });
      this.addEventListener("message", (event) => {
        if (++frames > 12 || typeof event.data !== "string") return;
        note("frame", { type: /"type":"([^"]*)"/.exec(event.data)?.[1], bytes: event.data.length });
      });
      const send = this.send.bind(this);
      let sent = 0;
      this.send = (data) => {
        if (++sent <= 3 && typeof data === "string") note("send", { type: /"type":"([^"]*)"/.exec(data)?.[1] });
        return send(data);
      };
    }
  };
  const fetched = window.fetch;
  window.fetch = async (...args) => {
    const t = Date.now(), path = new URL(String(args[0]?.url ?? args[0]), location.href).pathname.replace(/[0-9a-f-]{36}/g, "id");
    const note = (status) => window.seen.push({ t, what: "fetch", path, status, ms: Date.now() - t });
    try {
      const response = await fetched(...args);
      note(response.status);
      return response;
    } catch (error) {
      note(0);
      throw error;
    }
  };
};

const drawAndTalk = async ([name, count, base]) => {
  const client = window.clients[name], transport = client.whiteboard.transport();
  let scene;
  transport.subscribe((event) => { if (event.sceneId) scene = event.sceneId; });
  await transport.startSceneSubscription();
  await transport.setPresentation(true);
  for (let w = 0; w < 50 && !scene; w++) await new Promise((r) => setTimeout(r, 100));
  const points = Array.from({ length: 80 }, (_, s) => [s * 3, Math.sin(s / 3) * 12]);
  for (let s = 0; s < count; s += 10) await transport.submitUpdate({ sceneId: scene, syncAll: false, elements: Array.from({ length: 10 }, () => ({ id: crypto.randomUUID(), type: "freedraw", version: 1, versionNonce: 7, index: "a0", isDeleted: false, payload: { ...base, points } })) });
  for (let c = 0; c < 10; c++) await client.chat.send({ text: "Message " + c + " of this class" }).catch(() => {});
};

// OLD_SDK=<folder of a published client>: everybody has that one installed.
const sdk = process.env.OLD_SDK ? process.env.OLD_SDK + "/package/dist/index.js" : "./sdks/typescript/client/src/index.ts";
const source = `import {createSpaceClient} from "${sdk}";
window.joinOne=async(space,baseUrl,who)=>{
  const client=createSpaceClient({space,baseUrl,getAccess:({reason,replaceMediaConnection})=>window.access_(who,{reason,replaceMediaConnection})});
  window.clients[who]=client;let last;
  const note=()=>{const {connection}=client.getSnapshot();const now=connection.status+"/"+(connection.syncHealth??"");if(now!==last){last=now;window.seen.push({t:Date.now(),what:"state",who,state:now});}};
  let heard;
  const hears=()=>{const all=client.getSnapshot().participants?.roster??[];const now=all.filter((p)=>p.presence?.state==="connected").map((p)=>p.displayName).sort().join("|");if(now!==heard){heard=now;window.seen.push({t:Date.now(),what:"connected",who,now});}};
  client.subscribe(note);client.subscribe(hears);note();await client.join({displayName:who,microphone:false,camera:false});
};`;

// The call server refuses new classes while this shared box is busy.
const patiently = async (make) => {
  for (let n = 0; ; n++) try { return await make(); } catch (error) { if (n === 30) throw error; await new Promise((r) => setTimeout(r, 10_000)); }
};

export async function heldClasses(run, receiver) {
  const { createChalkServerClient, getAccessRefreshState } = await serverSdk(run.directory);
  const chalk = createChalkServerClient({ apiKey: run.apiKey, tenantId: run.config.tenant_id, apiBaseURL: run.config.api_url, headers: { "User-Agent": "Chalk-Production-Proof/1.0", ...mediaProviders }, fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(30_000) }) });
  const bundle = (await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: "classes.ts" }, logLevel: "silent", nodePaths: [new URL("../../sdks/typescript/client/node_modules", import.meta.url).pathname], bundle: true, write: false, format: "iife", platform: "browser" })).outputFiles[0].text;
  const browser = await engineType().launch({ headless: true, args: ["--ignore-certificate-errors"] });
  const ends = [], pages = [], seats = new Map(), rooms = [], late = [];
  let moves = 0, lastMove = 0, opening = 0;
  // The first person moved starts a round: newcomers in classes that have moved and in classes that have not, and people who leave.
  const moved = () => {
    if (!busy || Date.now() - lastMove < 8_000) return;
    lastMove = Date.now();
    const round = ++moves;
    if (round > 2) return;
    [0, 9, 8, 1, 7, 6, 5].forEach((c, i) => late.push(run.wait(150 + i * 300).then(() => enter(c % classes, `Late ${round}-${i}`, "chat")).catch((e) => console.log("LATE_FAILED", round, i, String(e).slice(0, 200)))));
    // While both copies take people: somebody joins every 2.5 seconds, and somebody's network drops for a moment.
    if (round === 1) for (let i = 0; i < 20; i++) {
      const drops = `Load ${(i + 3) % classes}-1`;
      late.push(run.wait(3_000 + i * 2_500).then(() => enter(i % classes, `Between ${i}`, "chat")).catch((e) => console.log("LATE_FAILED", "between", i, String(e).slice(0, 200))));
      late.push(run.wait(4_200 + i * 2_500).then(() => seats.get(drops)?.page?.evaluate((who) => { window.seen.push({ t: Date.now(), what: "dropped", who }); window.lastSync.close(4000, "network"); }, drops)).catch(() => {}));
    }
    [3, 6].forEach((c, i) => late.push(run.wait(400 + i * 500).then(() => leave(`Load ${c % classes}-${round + 1}`)).catch((e) => console.log("LEAVE_FAILED", String(e).slice(0, 200)))));
  };
  const leave = async (who) => {
    const page = seats.get(who)?.page;
    if (!page) return;
    await page.evaluate(async (who) => { window.work[who].stop = window.work[who].left = true; await window.clients[who].leave(); }, who);
    console.log("LEFT", who);
  };
  const enter = async (c, who, role) => {
    const { space, episode } = rooms[c], admission = await patiently(() => chalk.participants.admit(space.id, episode.id, { name: who, role: "owner" }));
    const seat = { grant: admission.access, used: false, space: space.id, episode: episode.id, participant: admission.participant.id, room: c };
    seats.set(who, seat);
    const page = (onePage && pages[0]) || (await newPage());
    await page.evaluate(([slug, api, who]) => window.joinOne(slug, api, who), [space.slug, run.config.api_url, who]);
    if (busy) await page.evaluate(work, [who, role, stroke(), Number(process.env.BUSY)]);
    seat.page = page;
    return page;
  };
  const newPage = async () => {
    const page = await (await browser.newContext({ userAgent: `Chrome person-${++opening}` })).newPage();
    await page.addInitScript(watchSockets);
    await page.exposeFunction("access_", async (who, request) => {
      const seat = seats.get(who);
      if (!seat.used) return (seat.used = true), seat.grant;
      seat.grant = await chalk.participants.issueAccess(seat.space, seat.episode, seat.participant, getAccessRefreshState(seat.grant), { replaceMediaConnection: request.replaceMediaConnection });
      return seat.grant;
    });
    if (busy) await page.exposeFunction("moved_", moved);
    await page.goto(receiver.origin);
    await page.addScriptTag({ content: bundle });
    pages.push(page);
    return page;
  };
  try {
    for (let c = 0; c < classes; c++) {
      if (classes > 20) await run.wait(4_000); // one API key may write 60 times a minute
      const space = await createSpace(run, undefined, { reuse: false }), { episode, end } = await patiently(() => createEpisode(run, space));
      ends.push(end);
      rooms.push({ space, episode });
      for (let p = 0; p < people; p++) {
        const who = `Load ${c}-${p}`, page = await enter(c, who, ["draw", "hand"][p] ?? "chat");
        if (p === 0 && process.env.BOARD !== "off") await page.evaluate(drawAndTalk, [who, strokes, stroke()]);
      }
    }
    console.log(`CLASSES_READY ${Date.now()} people=${seats.size} pages=${pages.length}`);
    while (!(await access(stop).then(() => true, () => false))) await run.wait(500);
    if (busy) {
      await Promise.allSettled(late);
      await Promise.all(pages.map((page) => page.evaluate(rest)));
      await run.wait(8_000);
      // Somebody who was not there reads the class as it is stored.
      for (let c = 0; c < classes; c++) await enter(c, `After ${c}`, "read");
      await run.wait(3_000);
      const all = (await Promise.all(pages.map((page) => page.evaluate(tally)))).flat();
      await writeFile(`${out}.tally`, JSON.stringify(all.map((one) => ({ ...one, room: seats.get(one.who).room }))));
    }
    await writeFile(out, JSON.stringify(await Promise.all(pages.map((page) => page.evaluate(() => window.seen)))));
    console.log("CLASSES_SAVED");
    return { people: seats.size };
  } finally {
    await browser.close().catch(() => {});
    await Promise.allSettled(ends.map((end) => end()));
  }
}
