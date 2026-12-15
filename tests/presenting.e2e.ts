// fallow-ignore-file complexity -- one end-to-end journey; its steps run in order across two browser sessions, so splitting it would hide the flow it proves.
import { expect } from "e2e";
import { test } from "@e2e-dev/web";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ports from "../scripts/dev/ports.json";
import { webMediaFixture } from "../scripts/web-proof/media.mjs";

const execFileAsync = promisify(execFile);

/** A minimal one-page PDF the chat attachment pipeline accepts. */
const PDF_BYTES = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj
xref
0 4
0000000000 65535 f 
0000000009 00000 n 
0000000052 00000 n 
0000000101 00000 n 
trailer<</Size 4/Root 1 0 R>>
startxref
156
%%EOF`;

/** A blank PDF with the given number of Letter pages, with a correct cross-reference table. */
function blankPdf(pages: number): Buffer {
  const kids = Array.from({ length: pages }, (_, index) => `${index + 3} 0 R`).join(" ");
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`, ...Array.from({ length: pages }, () => "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>")];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj${object}endobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}

/** A PDF whose pages each say their number in large type, so placed pages can be told apart on the Board. */
function numberedPdf(pages: number): Buffer {
  const pageIds = Array.from({ length: pages }, (_, index) => 4 + index * 2);
  const objects: string[] = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Kids[${pageIds.map((id) => `${id} 0 R`).join(" ")}]/Count ${pages}>>`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
  for (let index = 0; index < pages; index += 1) {
    const text = `BT /F1 96 Tf 150 420 Td (Page ${index + 1}) Tj ET 0 0 1 RG 8 w 60 60 492 672 re S`;
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents ${pageIds[index]! + 1} 0 R>>`);
    objects.push(`<</Length ${text.length}>>stream\n${text}\nendstream`);
  }
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj${object}endobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}

/** Drops a file on the call, the way a file dragged from the desktop arrives; it goes to the Stage as a presented Document. */
async function dropOnStage(page: Page, name: string, buffer: Buffer): Promise<void> {
  await page.evaluate(
    ([fileName, bytes]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], fileName, { type: "application/pdf" }));
      for (const type of ["dragenter", "dragover", "drop"]) window.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
    },
    [name, [...buffer]] as const,
  );
}

async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url);
  await page.getByLabel("Your name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Join call", exact: true }).click();
  await page.getByRole("button", { name: `Video tile for ${name}`, exact: true }).waitFor();
}

async function joinTwo(contexts: BrowserContext[]): Promise<[Page, Page]> {
  const [a, b] = await Promise.all(contexts.map((context) => context.newPage()));
  await a.goto(new URL("/space/", process.env.CHALK_PROOF_WEB_URL ?? `http://localhost:${ports.web}`).href);
  await a.getByLabel("Your name", { exact: true }).fill("Nora");
  await a.getByRole("button", { name: "Join call", exact: true }).click();
  await a.getByRole("button", { name: "Video tile for Nora", exact: true }).waitFor();
  const details = a.getByRole("dialog", { name: "Call details", exact: true });
  if (await details.isVisible()) await details.getByRole("button", { name: "Close", exact: true }).click();
  await b.goto(a.url());
  await b.getByLabel("Your name", { exact: true }).fill("Malik");
  await b.getByRole("button", { name: "Join call", exact: true }).click();
  for (const page of [a, b]) {
    await page.getByRole("button", { name: "Video tile for Nora", exact: true }).waitFor();
    await page.getByRole("button", { name: "Video tile for Malik", exact: true }).waitFor();
  }
  return [a, b];
}

test("one person presents a PDF and it lands on both stages", async () => {
  const browser = await chromium.launch();
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  for (const context of contexts) await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
  try {
    const [a, b] = await joinTwo(contexts);

    // A file dropped on the call goes to the Stage.
    await dropOnStage(a, "product-plan.pdf", Buffer.from(PDF_BYTES));

    // Both stages gain the document item: the presenter sees their tile, the viewer the same document.
    for (const page of [a, b]) {
      await expect.poll(async () => page.locator('[data-stage-item^="document:"]').count(), { timeout: 15_000 }).toBe(1);
    }
    await expect.poll(() => a.locator('[data-stage-item^="document:"][data-stage-role="primary"]').count(), { timeout: 10_000 }).toBe(1);

    // The presenter's tile either says the file is being prepared or, once rendered, shows the page named after the file.
    const tile = a.locator('[data-stage-item^="document:"]');
    await expect
      .poll(
        async () =>
          tile
            .getByText("Preparing your file")
            .or(tile.getByRole("img", { name: /product-plan\.pdf/ }))
            .count(),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    // The viewer's copy is the same document, so the presenter stopping removes it everywhere.
    const stop = a.getByRole("button", { name: "Stop showing", exact: true });
    if (await stop.isVisible().catch(() => false)) {
      await stop.click();
      for (const page of [a, b]) await expect.poll(() => page.locator('[data-stage-item^="document:"]').count(), { timeout: 10_000 }).toBe(0);
    }
  } finally {
    await browser.close();
  }
});

async function presentingEnabled(enabled: boolean): Promise<void> {
  const database = process.env.CHALK_DATABASE_URL ?? `postgres://postgres:postgres@127.0.0.1:${ports.postgres}/chalk_dev?sslmode=disable`;
  await execFileAsync("psql", [database, "-v", "ON_ERROR_STOP=1", "-q", "-c", `insert into presenting_settings (singleton, enabled) values (true, ${enabled}) on conflict (singleton) do update set enabled = excluded.enabled`]);
}

/** Painted pixels on the ink canvas over the Document page this person sees. */
async function inkPixels(page: Page): Promise<number> {
  return page.locator('[data-part="document-annotation-ink"] canvas').evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    if (!context || !canvas.width || !canvas.height) return 0;
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let alpha = 3; alpha < pixels.length; alpha += 4) if (pixels[alpha] > 0) painted += 1;
    return painted;
  });
}

/** Drags across the page itself; the ink box is the image box, and the fitted page sits centred in it. */
async function stroke(page: Page, from: readonly [number, number], to: readonly [number, number]): Promise<void> {
  const box = await page.locator('[data-part="document-annotation-ink"]').boundingBox();
  const natural = await page.locator("[data-document-viewer] img").evaluate((image: HTMLImageElement) => ({ width: image.naturalWidth, height: image.naturalHeight }));
  if (!box || !natural.width) throw new Error("The Document page has no ink box.");
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const width = natural.width * scale;
  const height = natural.height * scale;
  const left = box.x + (box.width - width) / 2;
  const top = box.y + (box.height - height) / 2;
  const at = ([x, y]: readonly [number, number]) => [left + width * x, top + height * y] as const;
  await page.mouse.move(...at(from));
  await page.mouse.down();
  for (let step = 1; step <= 8; step += 1) await page.mouse.move(...at([from[0] + ((to[0] - from[0]) * step) / 8, from[1] + ((to[1] - from[1]) * step) / 8]));
  await page.mouse.up();
}

/** Anyone who may draw finds the Board's tools already out; anyone else gets the Draw entry. */
async function openTools(page: Page): Promise<void> {
  const tools = page.getByRole("toolbar", { name: "Drawing tools" });
  const draw = page.locator("[data-document-viewer]").getByRole("button", { name: "Draw", exact: true });
  // The tools arrive once the page's annotation state has loaded, a moment after the page itself, so wait for either before choosing.
  await tools.or(draw).first().waitFor();
  if (!(await tools.isVisible())) await draw.click();
  await tools.waitFor();
}

/** The Board's Add a file sits at the end of its tool island. */
async function addFileFromBoard(page: Page) {
  await page.getByRole("button", { name: "Board", exact: true }).click();
  const tools = page.getByRole("toolbar", { name: "Drawing tools" });
  await tools.waitFor({ timeout: 30_000 });
  return Promise.all([page.waitForEvent("filechooser"), tools.getByRole("button", { name: "Add a file", exact: true }).click()]);
}

/** Placed file pages and ink are the Board's elements; every person's Board counts the same ones. */
async function boardElements(page: Page): Promise<number> {
  return Number((await page.locator(".chalk-board[data-primary]").getAttribute("data-elements")) ?? 0);
}

const boardShots = new URL("../.private/web-proof/e2e/board-file-pages/", import.meta.url);

const shots = new URL("../.private/web-proof/e2e/document-annotation/", import.meta.url);

test("marks drawn on a presented Document stay on their page for everyone, including a late joiner", async () => {
  const browser = await chromium.launch();
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  for (const context of contexts) await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
  try {
    const [nora, malik] = await joinTwo(contexts.slice(0, 2));
    await dropOnStage(nora, "two-pages.pdf", blankPdf(2));
    for (const page of [nora, malik]) await page.getByRole("img", { name: "two-pages.pdf, page 1" }).waitFor({ timeout: 60_000 });

    // The presenter draws on page 1 in their own colour.
    await openTools(nora);
    await stroke(nora, [0.2, 0.2], [0.8, 0.3]);
    for (const page of [nora, malik]) await expect.poll(() => inkPixels(page), { timeout: 10_000 }).toBeGreaterThan(0);
    const noraInk = await inkPixels(nora);

    // Page 2 has its own empty layer, and turning back finds page 1's marks.
    await nora.getByRole("button", { name: "Next page", exact: true }).click();
    for (const page of [nora, malik]) await page.getByRole("img", { name: "two-pages.pdf, page 2" }).waitFor();
    for (const page of [nora, malik]) await expect.poll(() => inkPixels(page), { timeout: 10_000 }).toBe(0);
    await nora.getByRole("button", { name: "Previous page", exact: true }).click();
    for (const page of [nora, malik]) await expect.poll(() => inkPixels(page), { timeout: 10_000 }).toBeGreaterThan(0);

    // A viewer draws too, and their Clear removes only their own marks.
    await openTools(malik);
    await stroke(malik, [0.2, 0.7], [0.8, 0.8]);
    await expect.poll(() => inkPixels(nora), { timeout: 10_000 }).toBeGreaterThan(noraInk);
    await nora.screenshot({ path: new URL("presenter-both-marks.png", shots).pathname });
    await malik.screenshot({ path: new URL("viewer-both-marks.png", shots).pathname });
    await malik.getByRole("toolbar", { name: "Drawing tools" }).getByRole("button", { name: "Clear my marks", exact: true }).click();
    await expect.poll(() => inkPixels(nora), { timeout: 10_000 }).toBe(noraInk);

    // Someone who joins now sees the presenter's marks on page 1.
    const late = await contexts[2].newPage();
    await join(late, nora.url(), "Ava");
    await late.getByRole("img", { name: "two-pages.pdf, page 1" }).waitFor({ timeout: 30_000 });
    await expect.poll(() => inkPixels(late), { timeout: 15_000 }).toBeGreaterThan(0);
    await late.screenshot({ path: new URL("late-joiner.png", shots).pathname });
  } finally {
    await browser.close();
  }
});

async function fromFileOptions(page: Page, item: string) {
  await page.getByRole("button", { name: "File options", exact: true }).click();
  return Promise.all([page.waitForEvent("filechooser"), page.getByRole("menuitem", { name: item }).click()]);
}

test("Replace file retires the old file, and a second presenter's file gives the Board back when removed", async () => {
  const browser = await chromium.launch();
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  for (const context of contexts) await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
  const shows = async (pages: Page[], name: string) => {
    for (const page of pages) await page.getByRole("img", { name: `${name}, page 1` }).waitFor({ timeout: 60_000 });
  };
  try {
    const [nora, malik] = await joinTwo(contexts);
    await dropOnStage(nora, "a.pdf", blankPdf(1));
    await shows([nora, malik], "a.pdf");

    const [replacement] = await fromFileOptions(nora, "Replace file");
    await replacement.setFiles({ name: "b.pdf", mimeType: "application/pdf", buffer: blankPdf(1) });
    await shows([nora, malik], "b.pdf");

    // Malik puts his own file up over Nora's, then removes it: Nora's current file comes back, never the one she replaced.
    const [own] = await fromFileOptions(malik, "Show my file instead");
    await own.setFiles({ name: "m.pdf", mimeType: "application/pdf", buffer: blankPdf(1) });
    await shows([nora, malik], "m.pdf");
    await malik.getByRole("button", { name: "File options", exact: true }).click();
    await malik.getByRole("menuitem", { name: "Remove from board" }).click();
    await shows([nora, malik], "b.pdf");

    await nora.getByRole("button", { name: "File options", exact: true }).click();
    await nora.getByRole("menuitem", { name: "Remove from board" }).click();
    for (const page of [nora, malik]) await expect.poll(() => page.locator('[data-stage-item^="document:"]').count(), { timeout: 15_000 }).toBe(0);
  } finally {
    await browser.close();
  }
});

test("a PDF's pages land on the Board canvas for everyone, and a long one asks which pages first", async () => {
  const browser = await chromium.launch();
  const contexts = await Promise.all([browser.newContext({ deviceScaleFactor: 2 }), browser.newContext({ deviceScaleFactor: 2 })]);
  for (const context of contexts) await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
  try {
    const [nora, malik] = await joinTwo(contexts);

    // A three-page file goes on the canvas whole, with no picker, and stays off the Stage.
    const [chooser] = await addFileFromBoard(nora);
    await chooser.setFiles({ name: "worksheet.pdf", mimeType: "application/pdf", buffer: numberedPdf(3) });
    await nora.getByText("Added pages 1 to 3 of worksheet.pdf").first().waitFor({ timeout: 90_000 });
    await malik.getByRole("button", { name: "Board", exact: true }).click();
    for (const page of [nora, malik]) await expect.poll(() => boardElements(page), { timeout: 30_000 }).toBe(3);
    expect(await nora.locator('[data-stage-item^="document:"]').count()).toBe(0);

    // Ink goes over a locked page, and the viewer sees it.
    const box = await nora.locator(".chalk-board[data-primary] canvas.interactive").boundingBox();
    if (!box) throw new Error("The Board has no canvas.");
    await nora.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
    await nora.mouse.down();
    for (let step = 1; step <= 10; step += 1) await nora.mouse.move(box.x + box.width * (0.4 + step * 0.02), box.y + box.height * (0.4 + step * 0.01));
    await nora.mouse.up();
    for (const page of [nora, malik]) await expect.poll(() => boardElements(page), { timeout: 15_000 }).toBe(4);
    await nora.screenshot({ path: new URL("teacher-pages-and-ink.png", boardShots).pathname });
    await malik.screenshot({ path: new URL("student-pages-and-ink.png", boardShots).pathname });

    // A twelve-page file asks which pages first, capped at ten, and places only the picked ones.
    const [long] = await addFileFromBoard(nora);
    await long.setFiles({ name: "textbook.pdf", mimeType: "application/pdf", buffer: numberedPdf(12) });
    const picker = nora.getByRole("dialog", { name: "Which pages go on the board?" });
    await picker.waitFor({ timeout: 90_000 });
    await picker.getByLabel("From page").fill("3");
    await picker.getByLabel("to").fill("5");
    await nora.screenshot({ path: new URL("page-picker.png", boardShots).pathname });
    await picker.getByRole("button", { name: "Add pages 3 to 5", exact: true }).click();
    for (const page of [nora, malik]) await expect.poll(() => boardElements(page), { timeout: 60_000 }).toBe(7);

    // Remove file pages takes every page off and leaves the ink.
    await nora.getByRole("button", { name: "Board menu", exact: true }).click();
    await nora.getByRole("menuitem", { name: "Remove file pages" }).click();
    for (const page of [nora, malik]) await expect.poll(() => boardElements(page), { timeout: 15_000 }).toBe(1);
  } finally {
    await browser.close();
  }
});

// Last in the file: Sync reads the switch once a second and trusts it for 1.5 s (Presenting.Availability), so a call
// joined right after this test could still be refused Presenting.
test("Add a file is hidden from the Board when Sync does not offer Presenting", async () => {
  await presentingEnabled(false);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const context = await browser.newContext();
    await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
    const page = await context.newPage();
    await page.goto(new URL("/space/", process.env.CHALK_PROOF_WEB_URL ?? `http://localhost:${ports.web}`).href);
    await page.getByLabel("Your name", { exact: true }).fill("Nora");
    await page.getByRole("button", { name: "Join call", exact: true }).click();
    await page.getByRole("button", { name: "Video tile for Nora", exact: true }).waitFor();
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.getByRole("toolbar", { name: "Drawing tools" }).waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: "Board menu", exact: true }).click();
    await page.getByRole("menu").waitFor();
    await expect.poll(async () => (await page.getByRole("menuitem", { name: "Add a file" }).count()) + (await page.getByRole("button", { name: "Add a file" }).count()), { timeout: 5_000 }).toBe(0);
  } finally {
    await browser?.close();
    await presentingEnabled(true);
  }
});
