// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SpaceClientContext } from "../../bindings/context";
import { createPreviewClient } from "../../test-support/preview-client";
import { DocumentToolbar, type DocumentToolbarProps } from "./DocumentToolbar";

afterEach(() => document.body.replaceChildren());

const pages = Array.from({ length: 12 }, (_, index) => ({ page: index + 1, status: "ready" as const, imageUrl: "", thumbnailUrl: "" }));

function render(props: Partial<DocumentToolbarProps>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const toolbar: DocumentToolbarProps = {
    documentId: "doc",
    mine: false,
    ready: true,
    page: 3,
    pageCount: 12,
    pages: pages as unknown as DocumentToolbarProps["pages"],
    zoom: 100,
    presenterName: "Nora Patel",
    browsing: false,
    onDownload: async () => {},
    onTurn: () => {},
    onZoom: () => {},
    onReturn: () => {},
    ...props,
  };
  act(() =>
    root.render(
      <SpaceClientContext.Provider value={createPreviewClient()}>
        <DocumentToolbar {...toolbar} />
      </SpaceClientContext.Provider>,
    ),
  );
  return root;
}

async function fileOptions(): Promise<string[]> {
  await act(async () => document.querySelector<HTMLButtonElement>("[aria-label='File options']")?.click());
  return [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].map((item) => item.textContent ?? "");
}

it("lets someone who may present put their own file up over another presenter's file", async () => {
  const picks: string[] = [];
  render({ onPresentAnother: () => void picks.push("pick") });
  expect(await fileOptions()).toContain("Show my file instead");
  await act(async () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent === "Show my file instead")?.click());
  expect(picks).toEqual(["pick"]);
});

it("offers the presenter Replace file, and no picker to someone who can't present", async () => {
  render({ mine: true, onPresentAnother: () => {} });
  expect(await fileOptions()).toContain("Replace file");
  document.body.replaceChildren();
  render({});
  const items = await fileOptions();
  expect(items).not.toContain("Replace file");
  expect(items).not.toContain("Show my file instead");
});

it("keeps the drawing tools and the page pill in one bottom row", () => {
  render({ toolsSlot: () => {} });
  const row = document.querySelector("[data-part=board-file-bottom]");
  expect(row?.querySelector("[data-part=document-tools]")).toBeTruthy();
  expect(row?.querySelector("[data-part=document-page-pill]")).toBeTruthy();
  expect(document.querySelectorAll("[data-part=document-page-pill]")).toHaveLength(1);
});

it("opens the page grid from the page number and turns to the chosen page", async () => {
  const turned: number[] = [];
  render({ onTurn: (page) => void turned.push(page) });
  await act(async () => document.querySelector<HTMLButtonElement>("[aria-label='Page 3 of 12, show all pages']")?.click());
  const grid = document.querySelector("[role=group][aria-label=Pages]");
  expect(grid?.querySelectorAll("[role=menuitem]")).toHaveLength(12);
  expect(grid?.querySelector("[aria-current=page]")?.getAttribute("aria-label")).toBe("Page 3");
  await act(async () => document.querySelector<HTMLElement>("[role=menuitem][aria-label='Page 7']")?.click());
  expect(turned).toEqual([7]);
});
