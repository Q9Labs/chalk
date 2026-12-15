// fallow-ignore-file complexity -- one end-to-end journey across two browser sessions; splitting it would hide the flow it proves.
import { expect } from "e2e";
import { test } from "@e2e-dev/web";
import { chromium } from "playwright";
import { webMediaFixture } from "../scripts/web-proof/media.mjs";
import { addFileFromBoard, boardElements, joinTwo, numberedPdf } from "./presenting-call";

const boardShots = new URL("../.private/web-proof/e2e/board-file-pages/", import.meta.url);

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
    // The Board is shared: Nora opening it opened it for Malik too.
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
