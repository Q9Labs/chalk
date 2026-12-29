import { createCanvas } from "@napi-rs/canvas";
import { EPISODE_ID, ORIGIN_AUTHORITY_ID, RECORDING_ID } from "./scenario.js";

export interface PresentedMomentWire {
  readonly atMs: number;
  readonly page: { readonly assetId: string; readonly startedAtMs: number; readonly view?: { readonly zoom: number; readonly center: { readonly x: number; readonly y: number } | null } } | null;
}

export function presentedFiles(moments: readonly PresentedMomentWire[]): Buffer {
  return Buffer.from(JSON.stringify({ version: 1, recordingId: RECORDING_ID, episodeId: EPISODE_ID, originAuthorityId: ORIGIN_AUTHORITY_ID, captureEpoch: 1, moments }));
}

/** A made-up worksheet or slide at the size Chalk prepares pages in. */
export async function presentedPage(shape: "tall" | "wide"): Promise<Buffer> {
  const [width, height] = shape === "tall" ? [1_131, 1_600] : [1_600, 900];
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#1c1c1c";
  context.font = "600 64px sans-serif";
  context.fillText(shape === "tall" ? "Worksheet 4: Fractions" : "What is a fraction?", 90, 150);
  context.font = "400 34px sans-serif";
  for (let line = 0; 260 + line * 92 < height - 80; line += 1) context.fillText(`${line + 1}.  Share ${line + 3} apples between ${line + 4} friends.`, 90, 260 + line * 92);
  return canvas.encode("webp", 90);
}
