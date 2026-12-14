import { describe, expect, it } from "vitest";
import { admitImages, filesFrom, fitWithin, formatBytes, MAX_REPORT_IMAGE_INPUT_BYTES, MAX_REPORT_IMAGES } from "./report-attachments";

const image = (name: string, type = "image/png", size = 10) => new File([new Uint8Array(size)], name, { type });

describe("report attachments", () => {
  it("accepts images up to the limit and says why the rest were left out", () => {
    expect(admitImages(0, [image("a.png"), image("b.jpg", "image/jpeg")])).toEqual({ accepted: [expect.any(File), expect.any(File)] });
    const full = admitImages(MAX_REPORT_IMAGES - 1, [image("a.png"), image("b.png")]);
    expect(full.accepted).toHaveLength(1);
    expect(full.notice).toBe("You can attach up to 4 images.");
  });

  it("refuses files that are not images and images that are too large", () => {
    expect(admitImages(0, [new File(["x"], "notes.pdf", { type: "application/pdf" })])).toEqual({ accepted: [], notice: "Only images can be attached. Use PNG, JPEG, WebP or GIF." });
    const huge = { name: "huge.png", type: "image/png", size: MAX_REPORT_IMAGE_INPUT_BYTES + 1 } as File;
    expect(admitImages(0, [huge, image("ok.png")])).toEqual({ accepted: [expect.objectContaining({ name: "ok.png" })], notice: "huge.png is over 25 MB." });
  });

  it("reads files from a paste or drop and ignores plain text", () => {
    const pasted = image("image.png");
    expect(filesFrom({ files: [pasted], items: [] } as unknown as DataTransfer)).toEqual([pasted]);
    expect(filesFrom({ files: [], items: [{ kind: "file", getAsFile: () => pasted }] } as unknown as DataTransfer)).toEqual([pasted]);
    expect(filesFrom({ files: [], items: [{ kind: "string", getAsFile: () => null }] } as unknown as DataTransfer)).toEqual([]);
    expect(filesFrom(null)).toEqual([]);
  });

  it("shrinks to the long edge without distorting and labels sizes plainly", () => {
    expect(fitWithin(5120, 2880)).toEqual({ width: 2560, height: 1440 });
    expect(fitWithin(1290, 2796)).toEqual({ width: 1181, height: 2560 });
    expect(fitWithin(1170, 2532)).toEqual({ width: 1170, height: 2532 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(240 * 1024)).toBe("240 KB");
    expect(formatBytes(3.25 * 1024 * 1024)).toBe("3.3 MB");
  });
});
