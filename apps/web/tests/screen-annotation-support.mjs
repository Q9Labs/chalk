export async function keepMarks(page) {
  await page.getByRole("button", { name: "More", exact: true }).click();
  const fade = page.getByRole("menuitemcheckbox", { name: "Marks fade" });
  if ((await fade.getAttribute("aria-checked")) === "true") await fade.click();
  await page.keyboard.press("Escape");
}

/** The ink canvas's box in the page, or null before it mounts. Runs in the page. */
export const bounds = () => {
  const box = document.querySelector('[data-part="screen-annotation-layer"]')?.getBoundingClientRect();
  return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
};

/** Whether the ink canvas has any visible mark. Runs in the page. */
export function hasInk() {
  const canvas = document.querySelector('[data-part="screen-annotation-layer"]');
  if (!(canvas instanceof HTMLCanvasElement)) return false;
  return (
    canvas
      .getContext("2d")
      ?.getImageData(0, 0, canvas.width, canvas.height)
      .data.some((alpha, index) => index % 4 === 3 && alpha > 50) ?? false
  );
}

/** The ink's vertical centre as a share of the canvas height, or -1 with no ink. Runs in the page. */
export function inkCenterY() {
  const canvas = document.querySelector('[data-part="screen-annotation-layer"]');
  if (!(canvas instanceof HTMLCanvasElement)) return -1;
  const pixels = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
  if (!pixels) return -1;
  let weight = 0;
  let sum = 0;
  for (let pixel = 0; pixel < canvas.width * canvas.height; pixel += 1) {
    const alpha = pixels[pixel * 4 + 3] ?? 0;
    weight += alpha;
    sum += alpha * Math.floor(pixel / canvas.width);
  }
  return weight > 0 ? sum / weight / canvas.height : -1;
}
