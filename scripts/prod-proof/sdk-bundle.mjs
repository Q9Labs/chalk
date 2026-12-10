import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const { build } = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url))("esbuild");

// The browser bundle every proof guest runs. The Leave proof builds it against the published baseline client too, so it may
// import only what that release exports: `lobby` adds the preconnect helper, which a baseline without the export cannot bundle.
export async function buildSdkBundle(entry, { lobby = false } = {}) {
  const result = await build({
    stdin: {
      contents: `import {createSpaceClient${lobby ? ", preconnect" : ""}} from ${JSON.stringify(entry)};
${lobby ? "window.proofLobby=async(baseUrl,dwellMs)=>{preconnect({baseUrl,keepWarmMs:dwellMs+1000});await new Promise((done)=>setTimeout(done,dwellMs));};\n" : ""}window.proofJoin=async(space,baseUrl,displayName)=>{
 const client=createSpaceClient({space,baseUrl,getAccess:({reason,replaceMediaConnection})=>window.proofAccess({reason,replaceMediaConnection})});
 window.proofClient=client;
 // The product plays remote audio through an element it registers with the client (AudioOutput); the client's receive health reads that registration. A muted element does the same here. A baseline client without the hook is left alone.
 const bound=new Set();const bindAudio=()=>{for(const {track} of client.getSnapshot().media.remote){if(track.kind!=="audio"||bound.has(track))continue;bound.add(track);const element=new Audio();element.srcObject=new MediaStream([track]);element.muted=true;document.body.append(element);const observation=client.media?.observeAudioElement?.(track,element);element.play().then(()=>observation?.played(undefined),(cause)=>observation?.played(cause));}};
 client.subscribe(bindAudio);await client.join({displayName,microphone:true,camera:true});
};`,
      resolveDir: process.cwd(),
      sourcefile: "proof.ts",
    },
    logLevel: "silent",
    nodePaths: [new URL("../../sdks/typescript/client/node_modules", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
  });
  return result.outputFiles[0].text;
}

// The Node server SDK a run mints guests' access with, built once per run directory: scenarios that run side by side share the
// directory, and a second build rewrote the file while the first scenario was importing it (createChalkServerClient missing).
const servers = new Map();
export function serverSdk(directory) {
  const outfile = `${directory}/sdk-server.mjs`;
  const entry = new URL("../../sdks/typescript/client/src/server/index.ts", import.meta.url).pathname;
  if (!servers.has(outfile))
    servers.set(
      outfile,
      build({ logLevel: "silent", entryPoints: [entry], bundle: true, outfile, format: "esm", platform: "node" }).then(() => import(pathToFileURL(outfile).href)),
    );
  return servers.get(outfile);
}
