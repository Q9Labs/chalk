// Lane 1 only, never committed to a branch that is pushed. One class whose people have installed older SDKs. The database is made
// busy (the table of the board's elements is locked), and in those seconds somebody opens the board and somebody's board comes back.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { engineType } from "./browser-engines.mjs";
import { createEpisode, createSpace } from "./proofs.mjs";
import { serverSdk } from "./sdk-bundle.mjs";
import { mediaProviders } from "./runtime.mjs";
const { build } = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url))("esbuild");
const run_ = promisify(execFile);
const seconds = (process.env.LOCKS ?? "4,14").split(",").map(Number);
const versions = process.env.OLD_BOARDS.split(",");

const lock = (s) => run_("docker", ["exec", "rig-pg", "bash", "-c", `psql -qAt -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "begin; lock table sync_whiteboard_elements in access exclusive mode; select pg_sleep(${s}); commit;"`]);

const source = (sdk) => `import {createSpaceClient} from "${sdk}";
window.sockets=[];const Native=window.WebSocket;
window.WebSocket=class extends Native{constructor(u,p){super(u,p);const kind=new URL(u).pathname;window.sockets.push([kind,this]);
 const note=(what)=>window.notes.push([Date.now(),kind,what]);this.addEventListener("open",()=>note("open"));this.addEventListener("close",(e)=>note("close "+e.code+" "+e.reason));
 this.addEventListener("message",(e)=>{if(typeof e.data!=="string"||/^\\/v1\\/(sync|agent)/.test(kind))return;const type=/"type":"([^"]*)"/.exec(e.data)?.[1];if(/snapshot|error|recover/.test(type??""))note(type+" "+(/"code":"([^"]*)"/.exec(e.data)?.[1]??""));});}};
window.notes=[];window.elements=new Set();
window.enter=async(space,baseUrl,who)=>{
  const client=createSpaceClient({space,baseUrl,getAccess:({reason,replaceMediaConnection})=>window.access_(who,{reason,replaceMediaConnection})});
  window.client=client;await client.join({displayName:who,microphone:false,camera:false}).catch((e)=>{throw new Error("join "+e.code+" "+e.message+" "+String(e.cause))});};
window.openBoard=()=>{const t=window.transport=window.client.whiteboard.transport();
  t.subscribe((event)=>{if(event.type==="recovering"||event.type==="error")window.notes.push([Date.now(),"client",event.type]);if(event.type!=="snapshot"&&event.type!=="update")return;window.scene=event.sceneId;if(event.type==="snapshot"){window.elements.clear();window.notes.push([Date.now(),"client","snapshot "+event.elements.length]);}for(const e of event.elements)window.elements.add(e.id);});
  t.startSceneSubscription().catch((e)=>window.notes.push([Date.now(),"client","subscribe "+String(e)]));};
window.dropBoard=()=>{for(const [kind,s] of window.sockets)if(/whiteboard/.test(kind)&&s.readyState===1)s.close();};
window.draw=async(n)=>{const ids=[];for(let i=0;i<n;i++){const id=crypto.randomUUID();await window.transport.submitUpdate({sceneId:window.scene,syncAll:false,elements:[{id,type:"freedraw",version:1,versionNonce:7,index:"a0",isDeleted:false,payload:{x:0,y:0,points:[[0,0],[5,5]],...window.base}}]}).then(()=>ids.push(id),(e)=>window.notes.push([Date.now(),"client","draw "+String(e.code??e)]));}return ids;};`;

// The call server refuses new classes while this shared box is busy.
const patiently = async (make) => { for (let n = 0; ; n++) try { return await make(); } catch (error) { if (n === 4) throw error; await new Promise((r) => setTimeout(r, 10_000)); } };

export async function oldBoards(run, receiver, stroke) {
  const { createChalkServerClient, getAccessRefreshState } = await serverSdk(run.directory);
  const chalk = createChalkServerClient({ apiKey: run.apiKey, tenantId: run.config.tenant_id, apiBaseURL: run.config.api_url, headers: { "User-Agent": "Chalk-Production-Proof/1.0", ...mediaProviders }, fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(30_000) }) });
  const bundle = async (version) => (await build({ stdin: { contents: source(version === "today" ? "./sdks/typescript/client/src/index.ts" : `/data/home/.t3/worktrees/chalk/lane1-slots/scratchpad/rigdata/oldsdk/v${version}/package/dist/index.js`), resolveDir: process.cwd(), sourcefile: "old.ts" }, logLevel: "silent", nodePaths: [new URL("../../sdks/typescript/client/node_modules", import.meta.url).pathname], bundle: true, write: false, format: "iife", platform: "browser" })).outputFiles[0].text;
  const browser = await engineType().launch({ headless: true, args: ["--ignore-certificate-errors"] });
  const ends = [], results = [];
  try {
    for (const version of versions) for (const s of seconds) {
      const code = await bundle(version), space = await createSpace(run, undefined, { reuse: false }), { episode, end } = await patiently(() => createEpisode(run, space));
      ends.push(end);
      const enter = async (who, js) => {
        const admission = await chalk.participants.admit(space.id, episode.id, { name: who, role: "owner" });
        let grant = admission.access, used = false;
        const page = await (await browser.newContext()).newPage();
        await page.exposeFunction("access_", async (_who, request) => used ? (grant = await chalk.participants.issueAccess(space.id, episode.id, admission.participant.id, getAccessRefreshState(grant), { replaceMediaConnection: request.replaceMediaConnection })) : ((used = true), grant));
        await page.goto(receiver.origin);
        await page.addScriptTag({ content: js });
        await page.evaluate((base) => (window.base = base), stroke());
        await patiently(() => page.evaluate(([slug, api, who]) => window.enter(slug, api, who), [space.slug, run.config.api_url, who]).catch((e) => { console.log("ENTER", version, String(e).slice(0, 300)); throw e; }));
        return page;
      };
      const open = async (page) => { await page.evaluate(() => window.openBoard()); await page.waitForFunction(() => window.scene, undefined, { timeout: 30_000 }); };
      const teacher = await enter("Teacher", code), back = await enter("Back", code), fresh = await enter("New", code);
      await open(teacher); await teacher.evaluate(() => window.transport.setPresentation?.(true)); await open(back);
      const drawn = await teacher.evaluate(() => window.draw(20));
      await run.wait(1_500);
      // One person's board loses its connection, twenty more strokes come, and the database is busy when both boards ask.
      await back.context().setOffline(true); await back.evaluate(() => window.dropBoard());
      drawn.push(...(await teacher.evaluate(() => window.draw(20))));
      const locked = Date.now(), held = lock(s);
      await run.wait(400);
      await back.context().setOffline(false);
      await fresh.evaluate(() => window.openBoard());
      await held;
      const freed = Date.now();
      const missing = (page) => page.evaluate((ids) => ids.filter((id) => !window.elements.has(id)).length, drawn);
      const whole = {};
      while (Date.now() - freed < 25_000) {
        for (const [who, page] of [["back", back], ["fresh", fresh]]) if (!whole[who] && !(await missing(page))) whole[who] = Date.now() - locked;
        if (whole.back && whole.fresh) break;
        await run.wait(100);
      }
      const notes = async (page) => (await page.evaluate(() => window.notes)).filter(([t]) => t >= locked - 200).map(([t, k, w]) => `${((t - locked) / 1000).toFixed(1)} ${k.split("/").pop()} ${w}`);
      const one = { version, locked: s, really: (freed - locked) / 1000, drawn: drawn.length, back: { whole: whole.back ?? null, missing: await missing(back), notes: await notes(back) }, fresh: { whole: whole.fresh ?? null, missing: await missing(fresh), notes: await notes(fresh) } };
      results.push(one);
      console.log("OLD_BOARD", JSON.stringify(one));
      for (const page of [teacher, back, fresh]) await page.context().close();
      await end();
    }
    await writeFile(process.env.CLASSES_OUT, JSON.stringify(results, null, 1));
    return { people: 3 };
  } finally {
    await browser.close().catch(() => {});
    await Promise.allSettled(ends.map((end) => end()));
  }
}
