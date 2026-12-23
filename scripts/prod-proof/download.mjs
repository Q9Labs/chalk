import { measured } from "./runtime.mjs";

const megabytes = (bytes) => (bytes / 1e6).toFixed(1);

/**
 * Downloads the exported MP4 the way a person does: a slow link takes longer, and only a download that stops moving fails.
 * The failure messages print in a public log, so they hold sizes and times and never the signed address.
 */
export async function downloadExport(url, headers, signal, { stallMs = 30_000, limitMs = 5 * 60_000 } = {}) {
  const started = Date.now();
  const stalled = new AbortController();
  const limit = AbortSignal.timeout(limitMs);
  const stall = setTimeout(() => stalled.abort(), stallMs);
  const chunks = [];
  let received = 0;
  let expected = 0;
  const progress = () => `${megabytes(received)} of ${expected ? megabytes(expected) : "an unknown number of"} MB after ${((Date.now() - started) / 1000).toFixed(1)} s`;
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.any([stalled.signal, limit, signal]) });
    measured(response.ok, `MP4 download failed: HTTP ${response.status}`);
    expected = Number(response.headers.get("content-length") ?? 0);
    for await (const chunk of response.body) {
      stall.refresh();
      chunks.push(chunk);
      received += chunk.length;
    }
  } catch (error) {
    measured(!stalled.signal.aborted, `MP4 download stopped moving for ${stallMs / 1000} s: ${progress()}`);
    measured(!limit.aborted, `MP4 download was still running at its ${limitMs / 1000} s limit: ${progress()}`);
    throw error;
  } finally {
    clearTimeout(stall);
  }
  console.log(`MP4 downloaded: ${progress()}`);
  return Buffer.concat(chunks);
}
