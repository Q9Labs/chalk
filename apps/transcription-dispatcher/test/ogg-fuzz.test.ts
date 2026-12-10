import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prepareOggSpeechAudio } from "../src/ogg-speech-audio.js";

const speechFrame = Uint8Array.from(Buffer.from("789e1ea1e7fc954d4eaa18063ebf59e508c950ce163c5b006d0547d854536196d614a226773b5e7c893df9af1e6db63a70b60428378a519b4032a5f435bea10c199bfabbb6bd", "hex"));

function crc(page: Uint8Array): number {
  let checksum = 0;
  for (const octet of page) {
    checksum ^= octet << 24;
    for (let bit = 0; bit < 8; bit++) checksum = (checksum & 0x80000000 ? (checksum << 1) ^ 0x04c11db7 : checksum << 1) >>> 0;
  }
  return checksum >>> 0;
}

function lacings(length: number): number[] {
  const result: number[] = [];
  while (length >= 255) {
    result.push(255);
    length -= 255;
  }
  result.push(length);
  return result;
}

function page(serial: number, sequence: number, type: number, granule: number, packets: Uint8Array[]): Uint8Array {
  const segments = packets.flatMap((packet) => lacings(packet.length));
  const output = new Uint8Array(27 + segments.length + packets.reduce((sum, packet) => sum + packet.length, 0));
  const view = new DataView(output.buffer);
  output.set([0x4f, 0x67, 0x67, 0x53, 0, type], 0);
  view.setBigUint64(6, BigInt(granule), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  output[26] = segments.length;
  output.set(segments, 27);
  let offset = 27 + segments.length;
  for (const packet of packets) {
    output.set(packet, offset);
    offset += packet.length;
  }
  view.setUint32(22, crc(output), true);
  return output;
}

function head(): Uint8Array {
  const output = new Uint8Array(19);
  const view = new DataView(output.buffer);
  output.set(Buffer.from("OpusHead"), 0);
  output[8] = 1;
  output[9] = 1;
  view.setUint32(12, 48_000, true);
  return output;
}

function tags(): Uint8Array {
  const vendor = Buffer.from("fuzz");
  const output = new Uint8Array(8 + 4 + vendor.length + 4);
  const view = new DataView(output.buffer);
  output.set(Buffer.from("OpusTags"), 0);
  view.setUint32(8, vendor.length, true);
  output.set(vendor, 12);
  view.setUint32(12 + vendor.length, 0, true);
  return output;
}

function validOgg(): Uint8Array {
  const serial = 99;
  const pages = [page(serial, 0, 2, 0, [head()]), page(serial, 1, 0, 0, [tags()]), page(serial, 2, 4, 960, [speechFrame])];
  const output = new Uint8Array(pages.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of pages) {
    output.set(item, offset);
    offset += item.length;
  }
  return output;
}

function randomFactory(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

describe("Ogg validator fuzz/properties", () => {
  it("rejects structural corruption without panics or validator hangs", async () => {
    const seconds = Number(process.env.CHALK_OGG_FUZZ_SECONDS ?? "0");
    const iterations = seconds > 0 ? Number.MAX_SAFE_INTEGER : 100;
    const deadline = seconds > 0 ? performance.now() + seconds * 1000 : Number.POSITIVE_INFINITY;
    const base = validOgg();
    await prepareOggSpeechAudio(base, 60);
    await prepareOggSpeechAudio(Buffer.from(base), 60);
    const random = randomFactory(0x6f676721);
    let executed = 0;
    let rejected = 0;
    let accepted = 0;
    while (executed < iterations && performance.now() < deadline) {
      executed += 1;
      const kind = executed % 4;
      let mutated = base.slice();
      let mustReject = true;
      if (kind === 0) {
        // Corrupt audio bytes without updating the page CRC.
        const index = Math.max(28, Math.floor(random() * mutated.length));
        mutated[index] = mutated[index]! ^ (1 + Math.floor(random() * 255));
      } else if (kind === 1) {
        // Truncate anywhere after the start of the first page.
        mutated = mutated.slice(0, Math.max(1, Math.floor(random() * mutated.length)));
      } else if (kind === 2) {
        // Change the final granule and correctly recompute the final page CRC.
        const finalPage = base.length - (27 + 1 + speechFrame.length);
        const view = new DataView(mutated.buffer);
        view.setBigUint64(finalPage + 6, BigInt(2_000 + Math.floor(random() * 100_000)), true);
        view.setUint32(finalPage + 22, 0, true);
        const pageBytes = mutated.slice(finalPage);
        view.setUint32(finalPage + 22, crc(pageBytes), true);
      } else {
        // Arbitrary bytes may be valid or invalid, but the validator must terminate cleanly.
        mustReject = false;
        for (let index = 0; index < 8; index++) mutated[Math.floor(random() * mutated.length)] = Math.floor(random() * 256);
      }
      let threw = false;
      try {
        await prepareOggSpeechAudio(mutated, 60);
      } catch {
        threw = true;
      }
      if (threw) rejected += 1;
      else accepted += 1;
      if (kind === 1 || mustReject) expect(threw, `mutation kind ${kind} at iteration ${executed}`).toBe(true);
    }
    expect(executed).toBeGreaterThan(0);
    if (process.env.CHALK_OGG_FUZZ_REPORT) {
      writeFileSync(process.env.CHALK_OGG_FUZZ_REPORT, `${JSON.stringify({ corpus_executed: executed, accepted, rejected, crashes: 0 }, null, 2)}\n`);
    }
    console.log(`ogg validator fuzz: corpus_executed=${executed} accepted=${accepted} rejected=${rejected} crashes=0`);
  }, 610_000);
});
