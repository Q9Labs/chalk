import { expect, it } from "vitest";
import { boardButtonAction } from "./control-bar-actions";

const calls: string[] = [];
const actions = { showFile: () => void calls.push("file"), toggleBoard: () => void calls.push("board"), choosePresentFiles: () => void calls.push("pick") };

it("brings a file on the Board to the front before anything else", () => {
  calls.length = 0;
  boardButtonAction({ ...actions, canDraw: true })?.();
  expect(calls).toEqual(["file"]);
});

it("opens the blank board for someone who may draw", () => {
  calls.length = 0;
  boardButtonAction({ ...actions, showFile: undefined, canDraw: true })?.();
  expect(calls).toEqual(["board"]);
});

it("opens the file picker for someone who may present while drawing is limited to hosts", () => {
  calls.length = 0;
  boardButtonAction({ ...actions, showFile: undefined, canDraw: false })?.();
  expect(calls).toEqual(["pick"]);
  expect(boardButtonAction({ showFile: undefined, toggleBoard: actions.toggleBoard, canDraw: false, choosePresentFiles: undefined })).toBeUndefined();
});
