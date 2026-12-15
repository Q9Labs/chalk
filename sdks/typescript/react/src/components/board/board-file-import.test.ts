import type { PresentingDocumentManifest, SpaceClient } from "@q9labsai/chalk-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardFilePrepared } from "@q9labsai/chalk-whiteboard/react";
import { presentingBoardFileImport } from "./board-file-import";

async function pages(prepared: Promise<BoardFilePrepared>) {
  const result = await prepared;
  if ("refusal" in result) throw new Error(`Refused: ${result.refusal}`);
  return result;
}

const pdf = (pages = 1) => new File([new Uint8Array(pages * 100).fill(1)], "lesson.pdf", { type: "application/pdf" });

function manifest(pages: number, ready: readonly number[], status: PresentingDocumentManifest["status"] = "ready"): PresentingDocumentManifest {
  return {
    documentId: "doc-1",
    attachmentId: "att-1",
    fileName: "lesson.pdf",
    status,
    pageCount: pages,
    pages: Array.from({ length: pages }, (_, index) => ({
      page: index + 1,
      width: 1236,
      height: 1600,
      status: ready.includes(index + 1) ? ("ready" as const) : ("pending" as const),
      ...(ready.includes(index + 1) ? { imageUrl: `https://files.example/p${index + 1}.webp`, thumbnailUrl: `https://files.example/t${index + 1}.webp` } : {}),
    })),
  };
}

function fakeClient(manifests: PresentingDocumentManifest[]) {
  const calls = { upload: 0, prepare: [] as string[], present: 0, manifest: 0 };
  const client = {
    chat: { files: { upload: async () => (calls.upload++, { attachmentId: "att-1" }) } },
    presenting: {
      prepare: async (attachmentId: string) => (calls.prepare.push(attachmentId), "doc-1"),
      present: async () => (calls.present++, { kind: "accepted", revision: 1, documentId: "doc-1" }),
      manifest: async () => manifests[Math.min(calls.manifest++, manifests.length - 1)]!,
    },
  } as unknown as SpaceClient;
  return { client, calls };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("presentingBoardFileImport", () => {
  it("uploads the file, prepares its pages without presenting it, and loads a page's image", async () => {
    const { client, calls } = fakeClient([manifest(3, [1, 2, 3])]);
    const fetches: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => (fetches.push(url), new Response(new Blob(["RIFF"], { type: "image/webp" }))));
    const files = presentingBoardFileImport(client, ["pdf"]);

    const source = await pages(files.prepare(pdf(), new AbortController().signal));

    expect(calls).toMatchObject({ upload: 1, prepare: ["att-1"], present: 0 });
    expect(source).toMatchObject({ fileName: "lesson.pdf", pageCount: 3 });
    expect(source.pages.map((page) => page.page)).toEqual([1, 2, 3]);
    const blob = await source.load(2, new AbortController().signal);
    expect(blob.type).toBe("image/webp");
    expect(fetches).toEqual(["https://files.example/p2.webp"]);
  });

  it("waits for the inventory, then for a page that is still rendering", async () => {
    vi.useFakeTimers();
    const { client, calls } = fakeClient([{ ...manifest(0, []), status: "preparing", pageCount: undefined, pages: [] }, manifest(2, [1]), manifest(2, [1, 2])]);
    vi.stubGlobal("fetch", async () => new Response(new Blob(["RIFF"], { type: "image/webp" })));
    const files = presentingBoardFileImport(client, ["pdf"]);

    const preparing = pages(files.prepare(pdf(), new AbortController().signal));
    await vi.advanceTimersByTimeAsync(600);
    const source = await preparing;
    expect(source.pageCount).toBe(2);
    const loading = source.load(2, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(600);
    await expect(loading).resolves.toBeInstanceOf(Blob);
    expect(calls.manifest).toBe(3);
  });

  it("refuses an unsupported file before uploading it, with a reason a person can act on", async () => {
    const { client, calls } = fakeClient([manifest(1, [1])]);
    const files = presentingBoardFileImport(client, ["pdf"]);
    const zip = new File(["x"], "notes.zip", { type: "application/zip" });

    await expect(files.prepare(zip, new AbortController().signal)).resolves.toEqual({ refusal: "notes.zip can't go on the board. Try a PDF, slides or an image." });
    expect(calls.upload).toBe(0);
  });

  it("passes the renderer's failure on as a refusal", async () => {
    const failed = { ...manifest(0, [], "failed"), failure: { code: "encrypted", message: "This PDF is password protected." } };
    const { client } = fakeClient([failed]);
    const files = presentingBoardFileImport(client, ["pdf"]);

    await expect(files.prepare(pdf(), new AbortController().signal)).resolves.toEqual({ refusal: "This PDF is password protected." });
  });
});
