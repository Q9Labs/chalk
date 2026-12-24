// Checks a deployed catcher the way a proof uses it: node check.mjs <file that holds its address>. Prints no address.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { catcherRequest } from "../webhook-transport.mjs";

const rounds = 20;
const base = (await readFile(process.argv[2], "utf8")).trim();
const { uuid } = await catcherRequest(base, "/token", "POST", { default_status: 204, request_limit: 50 });
try {
  for (let round = 0; round < rounds; round++) {
    const sent = randomBytes(4096);
    const answer = await fetch(new URL(`/${uuid}`, base), { method: "POST", body: sent, signal: AbortSignal.timeout(15_000) });
    assert.equal(answer.status, 204, `webhook ${round} was not accepted`);
    const { data } = await catcherRequest(base, `/token/${uuid}/requests`);
    assert.equal(data.length, round + 1, `webhook ${round} is missing from the next list`);
    const raw = await catcherRequest(base, `/token/${uuid}/request/${data[0].uuid}/raw`, "GET", undefined, undefined, "arrayBuffer");
    assert.deepEqual(Buffer.from(raw), sent, `webhook ${round} came back changed`);
  }
} finally {
  await catcherRequest(base, `/token/${uuid}`, "DELETE", undefined, undefined, "arrayBuffer");
}
await assert.rejects(catcherRequest(base, `/token/${uuid}/requests`), { status: 404 });
console.log(`The catcher returned ${rounds} of ${rounds} webhooks byte for byte in the very next list, and deleted them.`);
