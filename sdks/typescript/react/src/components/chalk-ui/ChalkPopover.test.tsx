// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

// Layout needs a real browser, so this pins the positioning contract instead: the call-states harness shows the real menu.
const positioned = vi.hoisted(() => [] as unknown[]);
vi.mock("@base-ui/react/popover", async (load) => {
  const { Popover } = await load<typeof import("@base-ui/react/popover")>();
  const Positioner = (props: ComponentProps<typeof Popover.Positioner>) => {
    positioned.push(props.collisionAvoidance);
    return <Popover.Positioner {...props} />;
  };
  return { Popover: { ...Popover, Positioner } };
});

const { ChalkPopover } = await import("./index");

afterEach(() => document.body.replaceChildren());

it("never moves a popover beside its trigger when it outgrows the room below, so the call menu stays put when Connection opens", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <ChalkPopover open label="Call details" trigger={<button type="button">Call details</button>}>
        <p>Menu</p>
      </ChalkPopover>,
    ),
  );
  expect(document.body.textContent).toContain("Menu");
  expect(positioned.at(-1)).toEqual({ fallbackAxisSide: "none" });
  act(() => root.unmount());
});
