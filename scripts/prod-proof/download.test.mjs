import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { downloadExport } from "./download.mjs";
import { publicFailure } from "./runtime.mjs";

const part = Buffer.alloc(100_000, 7);
const never = new AbortController().signal;

async function serving(t, handler) {
  const server = createServer((_, response) => void handler(response));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/export.mp4?X-Amz-Signature=private`;
}

/** The line the public log gets for this failure. It never holds the signed address. */
async function publicLine(download) {
  let line = "";
  await assert.rejects(download, (error) => {
    publicFailure("export", error, (text) => (line = text));
    return true;
  });
  assert.doesNotMatch(line, /private|127\.0\.0\.1/);
  return line;
}

test("a slow download that keeps moving finishes, although it outlasts the stall limit", async (t) => {
  const url = await serving(t, async (response) => {
    response.writeHead(200, { "Content-Length": part.length * 8 });
    for (let index = 0; index < 8; index++) {
      response.write(part);
      await delay(100);
    }
    response.end();
  });
  const started = Date.now();
  const bytes = await downloadExport(url, {}, never, { stallMs: 400 });
  assert.equal(bytes.length, part.length * 8);
  assert.ok(Date.now() - started > 700);
});

test("a download that stops moving fails, and the public line says how far it got", async (t) => {
  const url = await serving(t, (response) => {
    response.writeHead(200, { "Content-Length": part.length * 8 });
    response.write(part);
  });
  assert.match(await publicLine(downloadExport(url, {}, never, { stallMs: 200 })), /MP4 download stopped moving for 0\.2 s: 0\.1 of 0\.8 MB after/);
});

test("an endless download, a refusal and a cancelled run each fail as themselves", async (t) => {
  const endless = await serving(t, async (response) => {
    response.writeHead(200);
    while (!response.destroyed) {
      response.write(part);
      await delay(50);
    }
  });
  assert.match(await publicLine(downloadExport(endless, {}, never, { stallMs: 5_000, limitMs: 300 })), /still running at its 0\.3 s limit/);
  assert.match(await publicLine(downloadExport(endless, {}, AbortSignal.timeout(100))), /failed \(timeout\)$/);
  const refused = await serving(t, (response) => response.writeHead(403).end());
  assert.match(await publicLine(downloadExport(refused, {}, never)), /MP4 download failed: HTTP 403/);
});
