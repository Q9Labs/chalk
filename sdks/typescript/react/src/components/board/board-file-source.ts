import type { PresentingDocumentManifest, PresentingFormatId, SpaceClient } from "@q9labsai/chalk-client";
import type { BoardFilePrepared, BoardFileSource } from "@q9labsai/chalk-whiteboard/react";
import { presentingFileProblem } from "../stage/presenting-files";

/** How long a file may take to render before the Board gives up on it. Rendering is a few seconds a page on a cold renderer. */
const PREPARE_TIMEOUT_MS = 180_000;
const POLL_MS = [500, 1000, 1500, 2000];
/** Page image links live for two minutes; reuse a manifest only while its links are well inside that. */
const MANIFEST_FRESH_MS = 60_000;

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

const refusals = {
  unsupported: (name: string) => `${name} can't go on the board. Try a PDF, slides or an image.`,
  too_big: (name: string) => `${name} is over 25 MB.`,
  empty: (name: string) => `${name} is empty.`,
};

/** The renderer refused the file, such as a password-protected PDF; its reason goes to the person as it is. */
class Refused extends Error {}

/**
 * Refuses a file the Board can't take, or uploads it once, has the document renderer turn it into page images, and
 * reads those pages from the document's manifest without putting the file on the Stage.
 */
export async function prepareBoardFile(client: SpaceClient, formats: readonly PresentingFormatId[], file: File, signal: AbortSignal, now: () => number): Promise<BoardFilePrepared> {
  const problem = presentingFileProblem(file, formats);
  if (problem) return { refusal: refusals[problem](file.name) };
  const attachment = await client.chat.files.upload(file);
  signal.throwIfAborted();
  const documentId = await client.presenting.prepare(attachment.attachmentId);
  let latest: { readonly manifest: PresentingDocumentManifest; readonly at: number } | null = null;

  const poll = async (done: (manifest: PresentingDocumentManifest) => boolean, pollSignal: AbortSignal): Promise<PresentingDocumentManifest> => {
    const deadline = now() + PREPARE_TIMEOUT_MS;
    for (let attempt = 0; ; attempt += 1) {
      pollSignal.throwIfAborted();
      const manifest = await client.presenting.manifest(documentId);
      latest = { manifest, at: now() };
      if (manifest.status === "failed") throw new Refused(manifest.failure?.message ?? `${file.name} could not be read.`);
      if (done(manifest)) return manifest;
      if (now() > deadline) throw new Error("The file took too long to prepare.");
      await wait(POLL_MS[Math.min(attempt, POLL_MS.length - 1)] ?? 2000, pollSignal);
    }
  };

  let ready: PresentingDocumentManifest;
  try {
    ready = await poll((manifest) => Boolean(manifest.pageCount) && manifest.pages.length >= (manifest.pageCount ?? 0), signal);
  } catch (error) {
    if (error instanceof Refused) return { refusal: error.message };
    throw error;
  }
  const source: BoardFileSource = {
    fileName: ready.fileName,
    pageCount: ready.pageCount ?? ready.pages.length,
    pages: ready.pages.map(({ page, width, height, thumbnailUrl }) => ({ page, width, height, ...(thumbnailUrl ? { thumbnailUrl } : {}) })),
    load: async (page, loadSignal) => {
      const cached = latest && now() - latest.at < MANIFEST_FRESH_MS ? latest.manifest.pages.find((entry) => entry.page === page && entry.status === "ready" && entry.imageUrl) : undefined;
      const entry = cached ?? (await poll((manifest) => manifest.pages.some((candidate) => candidate.page === page && candidate.status === "ready" && candidate.imageUrl), loadSignal)).pages.find((candidate) => candidate.page === page);
      if (!entry?.imageUrl) throw new Error(`Page ${page} has no image.`);
      const response = await fetch(entry.imageUrl, { signal: loadSignal, credentials: "omit" });
      if (!response.ok) throw new Error(`Page ${page} could not be downloaded: HTTP ${response.status}.`);
      const blob = await response.blob();
      return blob.type.startsWith("image/") ? blob : new Blob([blob], { type: "image/webp" });
    },
  };
  return source;
}
