import { readFileSync } from "node:fs";
import { chromium, firefox, webkit } from "playwright";
const offer = readFileSync(process.argv[2], "utf8");
for (const [name, type] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  try {
    const browser = await type.launch();
    const page = await browser.newPage();
    const answer = await page.evaluate(async (sdp) => {
      const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
      await pc.setRemoteDescription({ type: "offer", sdp });
      const a = await pc.createAnswer();
      return a.sdp;
    }, offer);
    const lines = answer.split(/\r?\n/);
    const ext = lines.filter((l) => /transport-wide-cc|transport-cc|goog-remb/.test(l));
    console.log(`${name}: ${ext.length ? ext.join(" | ") : "NO TWCC/REMB LINES"}`);
    await browser.close();
  } catch (e) { console.log(`${name}: probe failed: ${String(e).slice(0, 150)}`); }
}
