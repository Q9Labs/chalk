import type { BrowserContext, Page } from "playwright";
import ports from "../scripts/dev/ports.json";

// Files and joins shared by the Presenting and Board file journeys.
/** A minimal one-page PDF the chat attachment pipeline accepts. */
export const PDF_BYTES = `%PDF-1.4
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
export function blankPdf(pages: number): Buffer {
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
export function numberedPdf(pages: number): Buffer {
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
export async function dropOnStage(page: Page, name: string, buffer: Buffer): Promise<void> {
  await page.evaluate(
    ([fileName, bytes]) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], fileName, { type: "application/pdf" }));
      for (const type of ["dragenter", "dragover", "drop"]) window.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
    },
    [name, [...buffer]] as const,
  );
}

export async function join(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url);
  await page.getByLabel("Your name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Join call", exact: true }).click();
  await page.getByRole("button", { name: `Video tile for ${name}`, exact: true }).waitFor();
}

export async function joinTwo(contexts: BrowserContext[]): Promise<[Page, Page]> {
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

/** The Board's Add a file sits at the end of its tool island; the Board opens first unless it already is. */
export async function addFileFromBoard(page: Page) {
  const tools = page.getByRole("toolbar", { name: "Drawing tools" });
  if (!(await tools.isVisible())) await page.getByRole("button", { name: "Board", exact: true }).click();
  await tools.waitFor({ timeout: 30_000 });
  // A narrow Board keeps it in the tool tray instead, beside every tool's name.
  const onIsland = tools.getByRole("button", { name: "Add a file", exact: true });
  if (!(await onIsland.isVisible())) await tools.getByRole("button", { name: /^Tools: / }).click();
  const button = (await onIsland.isVisible()) ? onIsland : page.locator(".chalk-board-tray").getByRole("button", { name: "Add a file", exact: true });
  return Promise.all([page.waitForEvent("filechooser"), button.click()]);
}

/** Placed file pages and ink are the Board's elements; every person's Board counts the same ones. */
export async function boardElements(page: Page): Promise<number> {
  return Number((await page.locator(".chalk-board[data-primary]").getAttribute("data-elements")) ?? 0);
}
