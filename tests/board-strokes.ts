import type { Page } from "playwright";

export const boardBox = () => {
  const box = document.querySelector(".chalk-board")?.getBoundingClientRect();
  return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
};

export async function drawStroke(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const box = await page.evaluate(boardBox);
  if (!box) throw new Error("The board did not open");
  // A narrow board keeps its tools in a tray behind the current-tool button.
  if (!(await page.getByRole("button", { name: "Pen", exact: true }).isVisible())) await page.getByRole("button", { name: /^Tools: / }).click();
  await page.getByRole("button", { name: "Pen", exact: true }).click();
  await page.mouse.move(box.x + box.width * from.x, box.y + box.height * from.y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to.x, box.y + box.height * to.y, { steps: 12 });
  await page.mouse.up();
}
