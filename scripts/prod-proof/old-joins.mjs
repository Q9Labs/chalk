// Lane 1 only, never committed to a branch that is pushed. Two people with one published SDK, admitted by the same version's server
// SDK, join one class with a microphone, send each other a message, and read the board. Every frame's type is noted.
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { engineType } from "./browser-engines.mjs";
import { createEpisode, createSpace } from "./proofs.mjs";
import { mediaProviders } from "./runtime.mjs";
import { stroke } from "./held-classes.mjs";
const { build } = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url))("esbuild");
const dir = (v) => `/data/home/.t3/worktrees/chalk/lane1-slots/scratchpad/rigdata/oldsdk/v${v}/package/dist`;
const patiently = async (make) => { for (let n = 0; ; n++) try { return await make(); } catch (error) { if (n === 12) throw error; await new Promise((r) => setTimeout(r, 10_000)); } };
const source = (v) => `import {createSpaceClient} from "${dir(v)}/index.js";
window.frames=[];const Native=window.WebSocket;
window.WebSocket=class extends Native{constructor(u,p){super(u,p);const kind=new URL(u).pathname.split("/").pop(),t0=Date.now(),note=(w)=>window.frames.length<80&&window.frames.push(kind+" "+(Date.now()-t0)+"ms "+w);note("dial");
 this.addEventListener("open",()=>note("open"));this.addEventListener("close",(e)=>note("close "+e.code+" "+e.reason));let n=0;
 this.addEventListener("message",(e)=>{window.lastFrame=e.data;if(typeof e.data==="string"&&++n<8)note("< "+(/"type":"([^"]*)"/.exec(e.data)?.[1])+(/error|refus|reject/.test(e.data.slice(0,300))?" "+e.data.slice(0,300):""));});
 const send=this.send.bind(this);let m=0;this.send=(d)=>{if(typeof d==="string"&&++m<5)note("> "+(/"type":"([^"]*)"/.exec(d)?.[1]));return send(d);};}};
window.enter=async(space,baseUrl,who)=>{const t=Date.now();
  const client=window.client=createSpaceClient({space,baseUrl,getAccess:(request)=>window.access_(request)});
  try{await client.join({displayName:who,microphone:true,camera:false});return {joined:true,ms:Date.now()-t};}
  catch(e){let c=[],x=e;while(x&&c.length<5){c.push([x.name,x.code,String(x.message).slice(0,300)]);x=x.cause;}return {joined:false,ms:Date.now()-t,why:c};}};
window.board=async(base)=>{const t=window.client.whiteboard.transport();let scene;window.seen=new Set();t.subscribe((e)=>{if(e.sceneId)scene=e.sceneId;for(const x of e.elements??[])window.seen.add(x.id);});await t.startSceneSubscription();for(let i=0;i<50&&!scene;i++)await new Promise((r)=>setTimeout(r,100));window.stroke=async()=>{const id=crypto.randomUUID();await t.submitUpdate({sceneId:scene,syncAll:false,elements:[{id,type:"freedraw",version:1,versionNonce:7,index:"a0",isDeleted:false,payload:{...base,points:[[0,0],[5,5]]}}]});return id;};};`;

export async function oldJoins(run, receiver) {
  const browser = await engineType().launch({ headless: true, args: ["--ignore-certificate-errors", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  const results = [], ends = [];
  try {
    for (const v of process.env.OLD_JOINS.split(",")) {
      const one = { version: v };
      try {
        const js = (await build({ stdin: { contents: source(v), resolveDir: `/data/home/.t3/worktrees/chalk/lane1-slots/scratchpad/rigdata/oldsdk/v${v}`, sourcefile: "join.ts" }, logLevel: "silent", bundle: true, write: false, format: "iife", platform: "browser" })).outputFiles[0].text;
        const server = await import(`${dir(process.env.SERVER_SDK || v)}/server/index.js`);
        const chalk = server.createChalkServerClient({ apiKey: run.apiKey, tenantId: run.config.tenant_id, apiBaseURL: run.config.api_url, headers: { "User-Agent": "Chalk-Production-Proof/1.0", ...mediaProviders }, fetch: (i, init) => fetch(i, { ...init, signal: AbortSignal.timeout(30_000) }) });
        const space = await createSpace(run, undefined, { reuse: false }), { episode, end } = await patiently(() => createEpisode(run, space));
        ends.push(end);
        const pages = [];
        one.people = [];
        for (const who of ["One", "Two"]) {
          const admission = await chalk.participants.admit(space.id, episode.id, { name: who, role: "owner" });
          let grant = admission.access, used = false;
          const page = await (await browser.newContext({ permissions: ["microphone", "camera"] })).newPage();
          await page.exposeFunction("access_", async (request) => used ? (grant = await chalk.participants.issueAccess(space.id, episode.id, admission.participant.id, server.getAccessRefreshState(grant), { replaceMediaConnection: request.replaceMediaConnection })) : ((used = true), grant));
          await page.goto(receiver.origin);
          await page.addScriptTag({ content: js });
          const joined = await page.evaluate(([slug, api, who]) => window.enter(slug, api, who), [space.slug, run.config.api_url, who]);
          if (!joined.joined) joined.frames = await page.evaluate(() => window.frames);
          one.people.push(joined);
          pages.push(page);
        }
        if (one.people.every((p) => p.joined)) {
          for (const [i, page] of pages.entries()) one[`chat${i + 1}`] = await page.evaluate((i) => window.client.chat.send({ text: "Hello " + i }).then(() => "sent", (e) => String(e.code ?? e)), i + 1);
          try { for (const page of pages) await page.evaluate((b) => window.board(b), stroke()); const id = await pages[0].evaluate(() => window.stroke()); await run.wait(2_000); one.stroke = await pages[1].evaluate((id) => window.seen.has(id), id); } catch (e) { one.stroke = String(e).slice(0, 200); }
          await run.wait(3_000);
          one.state = await Promise.all(pages.map((page) => page.evaluate(() => { const s = window.client.getSnapshot(); return { status: s.connection.status, roster: s.participants?.roster?.length, chat: s.chat?.messages?.map((m) => m.text), remoteTracks: s.media?.remote?.length }; })));
        }
        for (const page of pages) await page.context().close();
        await end();
      } catch (error) { one.failed = String(error?.stack ?? error).slice(0, 600); }
      results.push(one);
      console.log("OLD_JOIN", JSON.stringify(one));
    }
    await writeFile(process.env.CLASSES_OUT, JSON.stringify(results, null, 1));
    return { people: 2 };
  } finally {
    await browser.close().catch(() => {});
    await Promise.allSettled(ends.map((end) => end()));
  }
}
