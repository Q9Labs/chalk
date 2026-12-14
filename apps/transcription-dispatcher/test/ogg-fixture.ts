/** A tiny direct Ogg Opus batch (2.64 s of speech) and the MAI policy the Ogg tests share. */
export const policy = { timeoutMs: 5000, maxAudioBytes: 1_000_000, maxAudioSeconds: 60, maxResponseBytes: 100_000, maxTextChars: 10_000, maxSegments: 100, maxWords: 1000, maxRetries: 0, retryBaseDelayMs: 0, retryMaxDelayMs: 0, circuitFailureThreshold: 5, circuitCooldownMs: 1000 };
const speechFrame = Uint8Array.from(Buffer.from("789e1ea1e7fc954d4eaa18063ebf59e508c950ce163c5b006d0547d854536196d614a226773b5e7c893df9af1e6db63a70b60428378a519b4032a5f435bea10c199bfabbb6bd", "hex"));
const sourceSpans = [
  [840 * 48, 2_160 * 48, 0],
  [4_340 * 48, 5_660 * 48, 1_320 * 48],
] as const;
const packedTicks = 2_640 * 48;

function oggCRC(page: Uint8Array): number {
  let checksum = 0;
  for (const octet of page) {
    checksum ^= octet << 24;
    for (let bit = 0; bit < 8; bit++) checksum = (checksum & 0x80000000 ? (checksum << 1) ^ 0x04c11db7 : checksum << 1) >>> 0;
  }
  return checksum >>> 0;
}

function lacing(length: number): number[] {
  const values: number[] = [];
  while (length >= 255) {
    values.push(255);
    length -= 255;
  }
  values.push(length);
  return values;
}

function page(serial: number, sequence: number, headerType: number, granule: number, packets: Uint8Array[]): Uint8Array {
  const segments = packets.flatMap((packet) => lacing(packet.length));
  if (segments.length > 255) throw new Error("test page has too many segments");
  const payloadBytes = packets.reduce((sum, packet) => sum + packet.length, 0);
  const output = new Uint8Array(27 + segments.length + payloadBytes);
  const view = new DataView(output.buffer);
  output.set([0x4f, 0x67, 0x67, 0x53, 0, headerType], 0);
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
  view.setUint32(22, oggCRC(output), true);
  return output;
}

function opusHead(): Uint8Array {
  const output = new Uint8Array(19);
  const view = new DataView(output.buffer);
  output.set(Buffer.from("OpusHead", "ascii"), 0);
  output[8] = 1;
  output[9] = 1;
  view.setUint16(10, 0, true);
  view.setUint32(12, 48_000, true);
  view.setUint16(16, 0, true);
  output[18] = 0;
  return output;
}

function opusTags(withSpans: boolean): Uint8Array {
  const encoder = new TextEncoder();
  const vendor = encoder.encode("ogg-direct-test");
  const comment = withSpans ? encoder.encode(`CHALK_SOURCE_SPANS=${JSON.stringify({ v: 1, timebase: "opus48k", spans: sourceSpans })}`) : new Uint8Array();
  const output = new Uint8Array(8 + 4 + vendor.length + 4 + (withSpans ? 4 + comment.length : 0));
  const view = new DataView(output.buffer);
  output.set(encoder.encode("OpusTags"), 0);
  view.setUint32(8, vendor.length, true);
  output.set(vendor, 12);
  let offset = 12 + vendor.length;
  view.setUint32(offset, withSpans ? 1 : 0, true);
  offset += 4;
  if (withSpans) {
    view.setUint32(offset, comment.length, true);
    offset += 4;
    output.set(comment, offset);
  }
  return output;
}

export function directOgg(withSpans = true): Uint8Array {
  const serial = 42;
  const audioPackets = Array.from({ length: 132 }, () => speechFrame);
  const pages = [page(serial, 0, 2, 0, [opusHead()]), page(serial, 1, 0, 0, [opusTags(withSpans)]), page(serial, 2, 4, packedTicks, audioPackets)];
  const output = new Uint8Array(pages.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of pages) {
    output.set(item, offset);
    offset += item.length;
  }
  return output;
}
