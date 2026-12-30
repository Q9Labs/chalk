import { providerSchemaError } from "./errors.js";
import type { SpeechBatch } from "./speech-audio.js";

const RATE = 48_000;
const MAX_PACKET_BYTES = 64 * 1_024;
const MAX_SPANS = 4_096;
const MAX_BATCH_SECONDS = 60;
const SPAN_TAG = "CHALK_SOURCE_SPANS=";

export interface Span {
  sourceStart: number;
  sourceEnd: number;
  packedStart: number;
}

/** A packed batch taken apart: its Opus packets and which part of the microphone's sound each stretch holds. */
export interface OggSpeech {
  audioPackets: Uint8Array[];
  preSkipTicks: number;
  playableTicks: number;
  spans: Span[];
}

export function readOggSpeech(audio: Uint8Array, maxSeconds: number): OggSpeech {
  const { audioPackets, preSkipTicks, finalGranuleTicks, comments } = parseOggOpus(audio);
  const playableTicks = finalGranuleTicks - preSkipTicks;
  if (playableTicks < 1 || playableTicks > Math.min(maxSeconds, MAX_BATCH_SECONDS) * RATE) throw providerSchemaError("Ogg source exceeded duration bounds", "audio", "bounded <=60s 48 kHz mono Ogg Opus", undefined);
  return { audioPackets, preSkipTicks, playableTicks, spans: sourceSpans(comments, playableTicks) };
}

/** Direct Ogg input is already a speech batch. Validate its container and reuse its bytes unchanged. */
export function prepareOggSpeechAudio(audio: Uint8Array, maxSeconds: number): { batches: SpeechBatch[]; durationMs: number } {
  const { playableTicks, spans } = readOggSpeech(audio, maxSeconds);
  const durationSeconds = playableTicks / RATE;
  return {
    durationMs: Math.round(durationSeconds * 1_000),
    batches: [
      {
        audio,
        format: "ogg",
        durationSeconds,
        sourceSeconds(seconds, edge) {
          if (!Number.isFinite(seconds) || seconds < 0 || seconds > durationSeconds + 0.05) throw providerSchemaError("MAI timing exceeded uploaded speech", "timestamp", "uploaded duration", seconds);
          const packed = Math.min(playableTicks, Math.round(seconds * RATE));
          for (const span of spans) {
            const end = span.packedStart + span.sourceEnd - span.sourceStart;
            if (packed < end || (edge === "end" && packed === end) || span === spans.at(-1)) return (span.sourceStart + packed - span.packedStart) / RATE;
          }
          throw providerSchemaError("MAI timestamp has no source", "timestamp", "source-mapped timestamp", seconds);
        },
      },
    ],
  };
}

interface ParsedOgg {
  preSkipTicks: number;
  finalGranuleTicks: number;
  comments: string[];
  audioPackets: Uint8Array[];
}

function parseOggOpus(audio: Uint8Array): ParsedOgg {
  if (audio.length < 27) throw invalidOgg("truncated Ogg page");
  const parsed = parseOggPackets(audio);
  return validateOpusPackets(parsed.packets, parsed.finalGranuleTicks!);
}

interface OggPage {
  start: number;
  end: number;
  headerType: number;
  granule: bigint;
  serial: number;
  sequence: number;
  segmentTable: number;
  payloadStart: number;
  segmentCount: number;
  payloadBytes: number;
}

interface OggPacketState {
  serial?: number;
  expectedSequence: number;
  packetOpen: boolean;
  packetBytes: number;
  packetPieces: Uint8Array[];
  packets: Uint8Array[];
  finalGranuleTicks?: number;
  endOfStream: boolean;
}

function parseOggPackets(audio: Uint8Array): OggPacketState {
  let offset = 0;
  const state: OggPacketState = { expectedSequence: 0, packetOpen: false, packetBytes: 0, packetPieces: [], packets: [], endOfStream: false };
  while (offset < audio.length) {
    if (state.endOfStream || audio.length - offset < 27) throw invalidOgg(state.endOfStream ? "data after end of stream" : "truncated Ogg page");
    const page = readOggPage(audio, offset);
    validateOggPageOrder(page, state);
    appendOggPagePackets(audio, page, state);
    if (page.granule !== 0xffffffffffffffffn) {
      if (page.granule > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidOgg("Ogg granule position exceeds bound");
      state.finalGranuleTicks = Number(page.granule);
    }
    state.endOfStream = (page.headerType & 4) !== 0;
    offset = page.end;
  }
  if (!state.endOfStream || state.packetOpen || state.packets.length < 3 || state.finalGranuleTicks === undefined) throw invalidOgg("incomplete Ogg Opus stream");
  return state;
}

function readOggPage(audio: Uint8Array, start: number): OggPage {
  if (ascii(audio, start, 4) !== "OggS" || audio[start + 4] !== 0) throw invalidOgg("invalid Ogg page capture");
  const view = new DataView(audio.buffer, audio.byteOffset + start, 27);
  const headerType = audio[start + 5]!;
  if ((headerType & ~7) !== 0) throw invalidOgg("invalid Ogg page flags");
  const segmentCount = audio[start + 26]!;
  const segmentTable = start + 27;
  const payloadStart = segmentTable + segmentCount;
  if (payloadStart > audio.length) throw invalidOgg("truncated Ogg segment table");
  let payloadBytes = 0;
  for (let index = 0; index < segmentCount; index++) payloadBytes += audio[segmentTable + index]!;
  const end = payloadStart + payloadBytes;
  if (end > audio.length) throw invalidOgg("truncated Ogg page payload");
  // Buffer.slice aliases its input, so copy explicitly before zeroing the CRC field.
  const page = new Uint8Array(audio.subarray(start, end));
  page.fill(0, 22, 26);
  if (oggCRC(page) !== view.getUint32(22, true)) throw invalidOgg("Ogg CRC mismatch");
  return { start, end, headerType, granule: view.getBigUint64(6, true), serial: view.getUint32(14, true), sequence: view.getUint32(18, true), segmentTable, payloadStart, segmentCount, payloadBytes };
}

function validateOggPageOrder(page: OggPage, state: OggPacketState): void {
  state.serial ??= page.serial;
  if (page.serial !== state.serial || page.sequence !== state.expectedSequence) throw invalidOgg("Ogg stream sequence is invalid");
  state.expectedSequence += 1;
  if (((page.headerType & 1) !== 0) !== state.packetOpen) throw invalidOgg("Ogg continued packet flag is invalid");
  if (page.sequence === 0 && ((page.headerType & 2) === 0 || page.segmentCount !== 1 || page.payloadBytes < 19)) throw invalidOgg("missing Ogg Opus ID page");
}

function appendOggPagePackets(audio: Uint8Array, page: OggPage, state: OggPacketState): void {
  let position = page.payloadStart;
  for (let index = 0; index < page.segmentCount; index++) {
    const length = audio[page.segmentTable + index]!;
    state.packetBytes += length;
    if (state.packetBytes > MAX_PACKET_BYTES) throw invalidOgg("Ogg packet exceeds bound");
    state.packetPieces.push(audio.subarray(position, position + length));
    position += length;
    state.packetOpen = length === 255;
    if (length !== 255) {
      state.packets.push(concatPacket(state.packetPieces, state.packetBytes));
      state.packetPieces = [];
      state.packetBytes = 0;
    }
  }
}

function validateOpusPackets(packets: Uint8Array[], finalGranuleTicks: number): ParsedOgg {
  const identification = packets[0]!;
  if (identification.length !== 19 || ascii(identification, 0, 8) !== "OpusHead" || identification[8] !== 1 || identification[9] !== 1 || identification[18] !== 0) throw invalidOgg("Ogg stream is not mono Opus");
  const id = new DataView(identification.buffer, identification.byteOffset, identification.byteLength);
  const preSkipTicks = id.getUint16(10, true);
  const comments = parseOpusComments(packets[1]!);
  const audioPackets = packets.slice(2);
  let codedTicks = 0;
  let finalPacketTicks = 0;
  for (const packet of audioPackets) {
    finalPacketTicks = opusPacketSamples(packet);
    codedTicks += finalPacketTicks;
  }
  if (finalGranuleTicks < preSkipTicks || finalGranuleTicks > codedTicks || codedTicks - finalGranuleTicks > finalPacketTicks) throw invalidOgg("Ogg Opus granule position is invalid");
  return { preSkipTicks, finalGranuleTicks, comments, audioPackets };
}

function invalidOgg(reason: string): never {
  throw providerSchemaError("invalid Ogg Opus source", "audio", `spec-valid Ogg Opus (${reason})`, undefined);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, Math.min(length, bytes.length - start)).toString("ascii");
}

function concatPacket(pieces: Uint8Array[], bytes: number): Uint8Array {
  if (pieces.length === 1) return pieces[0]!;
  const packet = new Uint8Array(bytes);
  let offset = 0;
  for (const piece of pieces) {
    packet.set(piece, offset);
    offset += piece.length;
  }
  return packet;
}

function oggCRC(page: Uint8Array): number {
  let checksum = 0;
  for (const octet of page) {
    checksum ^= octet << 24;
    for (let bit = 0; bit < 8; bit++) {
      checksum = (checksum & 0x80000000 ? (checksum << 1) ^ 0x04c11db7 : checksum << 1) >>> 0;
    }
  }
  return checksum >>> 0;
}

function opusPacketSamples(payload: Uint8Array): number {
  if (payload.length === 0) throw invalidOgg("empty Opus packet");
  const configuration = payload[0]! >> 3;
  let samplesPerFrame: number;
  if (configuration < 12) samplesPerFrame = [480, 960, 1_920, 2_880][configuration % 4]!;
  else if (configuration < 16) samplesPerFrame = [480, 960][configuration % 2]!;
  else samplesPerFrame = [120, 240, 480, 960][configuration % 4]!;
  let frameCount: number;
  switch (payload[0]! & 0x03) {
    case 0:
      frameCount = 1;
      break;
    case 1:
    case 2:
      frameCount = 2;
      break;
    default:
      if (payload.length < 2 || (payload[1]! & 0x3f) === 0) throw invalidOgg("Opus frame count is invalid");
      frameCount = payload[1]! & 0x3f;
  }
  const samples = samplesPerFrame * frameCount;
  if (samples > 5_760) throw invalidOgg("Opus packet exceeds 120ms");
  return samples;
}

function parseOpusComments(packet: Uint8Array): string[] {
  if (packet.length < 16 || ascii(packet, 0, 8) !== "OpusTags") throw invalidOgg("missing OpusTags header");
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  let offset = 8;
  const vendorBytes = view.getUint32(offset, true);
  offset += 4;
  if (vendorBytes > packet.length - offset - 4) throw invalidOgg("OpusTags vendor is invalid");
  offset += vendorBytes;
  const count = view.getUint32(offset, true);
  offset += 4;
  if (count > 1_024) throw invalidOgg("OpusTags comment count exceeds bound");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const comments: string[] = [];
  for (let index = 0; index < count; index++) {
    if (offset + 4 > packet.length) throw invalidOgg("truncated OpusTags comment");
    const length = view.getUint32(offset, true);
    offset += 4;
    if (length > packet.length - offset) throw invalidOgg("truncated OpusTags comment value");
    try {
      comments.push(decoder.decode(packet.subarray(offset, offset + length)));
    } catch {
      throw invalidOgg("OpusTags comment is not UTF-8");
    }
    offset += length;
  }
  if (offset !== packet.length) throw invalidOgg("OpusTags has trailing bytes");
  return comments;
}

function sourceSpans(comments: string[], playableTicks: number): Span[] {
  const tagged = comments.filter((comment) => comment.startsWith(SPAN_TAG));
  if (tagged.length > 1) throw invalidOgg("duplicate source span tags");
  if (!tagged.length) return [{ sourceStart: 0, sourceEnd: playableTicks, packedStart: 0 }];
  let value: unknown;
  try {
    value = JSON.parse(tagged[0]!.slice(SPAN_TAG.length));
  } catch {
    throw invalidOgg("source span tag is not JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidOgg("source span tag is invalid");
  const tag = value as Record<string, unknown>;
  if (Object.keys(tag).sort().join(",") !== "spans,timebase,v" || tag.v !== 1 || tag.timebase !== "opus48k" || !Array.isArray(tag.spans) || tag.spans.length === 0 || tag.spans.length > MAX_SPANS) throw invalidOgg("source span tag is invalid");
  let packed = 0;
  let previousSourceEnd = 0;
  const spans = tag.spans.map((item): Span => {
    if (!Array.isArray(item) || item.length !== 3 || item.some((part) => typeof part !== "number" || !Number.isSafeInteger(part) || part < 0)) throw invalidOgg("source span entry is invalid");
    const [sourceStart, sourceEnd, packedStart] = item as [number, number, number];
    if (sourceEnd <= sourceStart || packedStart !== packed || sourceStart < previousSourceEnd) throw invalidOgg("source span ordering is invalid");
    packed += sourceEnd - sourceStart;
    previousSourceEnd = sourceEnd;
    return { sourceStart, sourceEnd, packedStart };
  });
  if (packed !== playableTicks) throw invalidOgg("source spans do not cover packed audio");
  return spans;
}
