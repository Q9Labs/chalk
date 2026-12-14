import { describe, expect, it } from "vitest";
import { problemReportRequest } from "./send-problem-report";

describe("problem report request", () => {
  it("keeps a text-only report as the JSON body the API already takes", () => {
    const request = problemReportRequest({ description: "Audio dropped", diagnostics: "Connection: connected" }, {});
    expect(request).toEqual({ body: JSON.stringify({ description: "Audio dropped", diagnostics: "Connection: connected" }), headers: { "Content-Type": "application/json" }, timeoutMs: 12_000 });
  });

  it("sends a voice note and screenshots as multipart parts beside the same JSON fields", async () => {
    const voiceNote = new File(["opus"], "voice-note.webm", { type: "audio/webm;codecs=opus" });
    const shot = new File(["png"], "image.png", { type: "image/png" });
    const request = problemReportRequest({ description: "" }, { voiceNote, attachments: [shot, shot] });
    expect(request.headers).toEqual({});
    expect(request.timeoutMs).toBe(45_000);
    const form = request.body as FormData;
    const report = form.get("report") as Blob;
    expect(report.type).toBe("application/json");
    expect(JSON.parse(await report.text())).toEqual({ description: "" });
    expect((form.get("voice_note") as File).name).toBe("voice-note.webm");
    expect(form.getAll("attachment").map((file) => (file as File).name)).toEqual(["image.png", "image.png"]);
  });
});
