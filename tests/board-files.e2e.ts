import { expect } from "e2e";
import { test } from "@e2e-dev/web";
import { chromium, type Browser, type Page } from "playwright";
import { webMediaFixture } from "../scripts/web-proof/media.mjs";
import { addFileFromBoard, boardElements, joinTwo, numberedPdf } from "./presenting-call";

const boardShots = new URL("../.private/web-proof/e2e/board-file-pages/", import.meta.url);

/** Two people in one call, both able to see the shared Board. */
async function twoInACall(browser: Browser): Promise<[Page, Page]> {
  const contexts = await Promise.all([browser.newContext({ deviceScaleFactor: 2 }), browser.newContext({ deviceScaleFactor: 2 })]);
  for (const context of contexts) await context.addInitScript(webMediaFixture(1, { permission: "granted" }));
  return joinTwo(contexts);
}

/** Waits until both people's Boards hold the given number of elements. */
async function bothSee(pages: readonly Page[], count: number, timeout: number) {
  for (const page of pages) await expect.poll(() => boardElements(page), { timeout }).toBe(count);
}

/** Picks a PDF of the given length through the Board's Add a file button. */
async function addPdf(page: Page, name: string, pageCount: number) {
  const [chooser] = await addFileFromBoard(page);
  await chooser.setFiles({ name, mimeType: "application/pdf", buffer: numberedPdf(pageCount) });
}

/** Draws one pen stroke across the middle of the Board. */
async function drawStroke(page: Page) {
  const box = await page.locator(".chalk-board[data-primary] canvas.interactive").boundingBox();
  if (!box) throw new Error("The Board has no canvas.");
  const at = (step: number) => [box.x + box.width * (0.4 + step * 0.02), box.y + box.height * (0.4 + step * 0.01)] as const;
  await page.mouse.move(...at(0));
  await page.mouse.down();
  for (let step = 1; step <= 10; step += 1) await page.mouse.move(...at(step));
  await page.mouse.up();
}

/** Picks pages 3 to 5 of a long file in the page picker. */
async function pickPagesThreeToFive(page: Page) {
  const picker = page.getByRole("dialog", { name: "Which pages go on the board?" });
  await picker.waitFor({ timeout: 90_000 });
  await picker.getByLabel("From page").fill("3");
  await picker.getByLabel("to").fill("5");
  await page.screenshot({ path: new URL("page-picker.png", boardShots).pathname });
  await picker.getByRole("button", { name: "Add pages 3 to 5", exact: true }).click();
}

test("a PDF's pages land on the Board canvas for everyone, and a long one asks which pages first", async () => {
  const browser = await chromium.launch();
  try {
    const [nora, malik] = await twoInACall(browser);
    const both = [nora, malik];

    // A three-page file goes on the canvas whole, with no picker, and stays off the Stage. The Board is shared, so
    // Nora opening it opened it for Malik too.
    await addPdf(nora, "worksheet.pdf", 3);
    await nora.getByText("Added pages 1 to 3 of worksheet.pdf").first().waitFor({ timeout: 90_000 });
    await bothSee(both, 3, 30_000);
    expect(await nora.locator('[data-stage-item^="document:"]').count()).toBe(0);

    // Ink goes over a locked page, and the viewer sees it.
    await drawStroke(nora);
    await bothSee(both, 4, 15_000);
    await nora.screenshot({ path: new URL("teacher-pages-and-ink.png", boardShots).pathname });
    await malik.screenshot({ path: new URL("student-pages-and-ink.png", boardShots).pathname });

    // A twelve-page file asks which pages first, capped at ten, and places only the picked ones.
    await addPdf(nora, "textbook.pdf", 12);
    await pickPagesThreeToFive(nora);
    await bothSee(both, 7, 60_000);

    // Remove file pages takes every page off and leaves the ink.
    await nora.getByRole("button", { name: "Board menu", exact: true }).click();
    await nora.getByRole("menuitem", { name: "Remove file pages" }).click();
    await bothSee(both, 1, 15_000);
  } finally {
    await browser.close();
  }
});
