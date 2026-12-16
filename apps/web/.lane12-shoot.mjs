// Usage: node shoot.mjs <origin> <outDir> <specJson>
// spec: [{ name, state, size: "desktop"|"phone", scheme: "dark"|"light", steps?: [{click}|{wait}|{eval}|{press}] }]
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
const [origin, outDir, specJson] = process.argv.slice(2);
const specs = JSON.parse(specJson);
mkdirSync(outDir, { recursive: true });
const SIZES = { desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false }, phone: { width: 390, height: 844, isMobile: true, hasTouch: true } };
const browser = await chromium.launch();
try {
  for (const spec of specs) {
    const size = SIZES[spec.size];
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.isMobile, hasTouch: size.hasTouch, colorScheme: spec.scheme, reducedMotion: "reduce" });
    await context.addCookies([{ name: "chalk_theme", value: spec.scheme, url: origin }]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(`${origin}/call-states.html?state=${spec.state}`, { waitUntil: "load" });
    await page.waitForTimeout(spec.settle ?? 2500);
    for (const step of spec.steps ?? []) {
      if (step.click) await page.getByRole("button", { name: step.click, exact: step.exact ?? true }).first().click({ timeout: 8000 });
      if (step.clickText) await page.getByText(step.clickText, { exact: true }).first().click({ timeout: 8000 });
      if (step.press) await page.keyboard.press(step.press);
      if (step.eval) await page.evaluate(step.eval);
      if (step.mouse) { await page.mouse.move(step.mouse[0], step.mouse[1]); }
      if (step.wheel) { await page.mouse.move(step.wheel[0], step.wheel[1]); await page.mouse.wheel(step.wheel[2], step.wheel[3]); }
      if (step.draw) { const [x0, y0, x1, y1] = step.draw; await page.mouse.move(x0, y0); await page.mouse.down(); for (let i = 1; i <= 12; i++) await page.mouse.move(x0 + ((x1 - x0) * i) / 12, y0 + ((y1 - y0) * i) / 12 + Math.sin(i) * 6); await page.mouse.up(); }
      await page.waitForTimeout(step.wait ?? 350);
    }
    const file = `${outDir}/${spec.name}.png`;
    await page.screenshot({ path: file });
    console.log(file, errors.length ? `errors: ${errors.slice(0, 3).join(" | ")}` : "");
    await context.close();
  }
} finally {
  await browser.close();
}
