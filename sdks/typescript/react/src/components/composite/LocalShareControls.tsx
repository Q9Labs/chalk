import type { ScreenShareOptions } from "@q9labsai/chalk-client";
import { usePhoneCall } from "../../internal/call-width";
import { ChalkButton, ChalkMenu, ChalkMenuItem } from "../chalk-ui";

/**
 * The header above your own shared screen. It sits in the tile's flow, so it never covers the preview.
 * The `:has()` rules here end in a class. A `group-has-*` utility ends in `*`, and one of those makes the browser restyle the whole call each time anything is added to it.
 * The sharer's title line and the drawing buttons are portalled in through the two hosts. While the sharer draws, the tools take the row and only Stop sharing stays.
 */
export function LocalShareControls({
  pending,
  onChangeShare,
  onStopSharing,
  titleHost,
  policyHost,
  noticeHost,
}: {
  readonly pending: boolean;
  readonly onChangeShare?: (options: ScreenShareOptions) => void;
  readonly onStopSharing?: () => void;
  readonly titleHost?: (element: HTMLElement | null) => void;
  readonly policyHost?: (element: HTMLElement | null) => void;
  readonly noticeHost?: (element: HTMLElement | null) => void;
}) {
  const phone = usePhoneCall();
  return (
    <div data-part="share-local-wrap" className="shrink-0">
      <div
        data-part="share-local-overlay"
        data-phone={phone ? "" : undefined}
        role="group"
        aria-label="Your share"
        className={`relative z-30 flex ${phone ? "h-12 pl-2.5" : "h-13 pl-3.5"} items-center gap-1.5 border-b border-[var(--chalk-line)] bg-[var(--chalk-surface)] pr-2 text-(length:--type-body) text-[var(--chalk-text)]`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 [[data-part=share-local-overlay]:has([data-part=sharer-title])_&]:flex-none [[data-part=share-local-overlay]:has([data-request])_&]:hidden [[data-part=share-local-overlay]:has([data-part=screen-annotation-toolbar])_&]:hidden">
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-[var(--chalk-danger)]" />
          <b className="truncate font-semibold">{phone ? "Sharing" : "You’re sharing"}</b>
        </div>
        <div ref={titleHost} className="contents" />
        <div ref={policyHost} className="contents [[data-part=share-local-overlay]:has([data-request])_&]:hidden" />
        {onChangeShare && !phone ? (
          <ChalkMenu
            trigger={
              <ChalkButton disabled={pending} data-helper-hide="" className="!h-[34px] !bg-[var(--chalk-raised)] !px-3.5 !text-[var(--chalk-text)] hover:!bg-[var(--chalk-hover)] [[data-part=share-local-overlay]:has([data-request])_&]:!hidden [[data-part=share-local-overlay]:has([data-part=screen-annotation-toolbar])_&]:!hidden">
                Change
              </ChalkButton>
            }
          >
            {(
              [
                { surface: "monitor", label: "Entire screen" },
                { surface: "window", label: "Window" },
                { surface: "browser", label: "Browser tab" },
              ] as const
            ).map((option) => (
              <ChalkMenuItem key={option.surface} onClick={() => onChangeShare({ surface: option.surface, audio: option.surface === "browser" })}>
                {option.label}
              </ChalkMenuItem>
            ))}
          </ChalkMenu>
        ) : null}
        {onStopSharing ? (
          <ChalkButton disabled={pending} tone="danger" className={`!h-[34px] !bg-[var(--chalk-danger)] !px-3.5 !text-[var(--chalk-on-overlay)] hover:!bg-[var(--chalk-danger-hover)]${phone ? " [[data-part=share-local-overlay]:has([data-request])_&]:!hidden" : ""}`} aria-label="Stop sharing" onClick={onStopSharing}>
            {phone ? "Stop" : "Stop sharing"}
          </ChalkButton>
        ) : null}
      </div>
      <div ref={noticeHost} className="contents" />
    </div>
  );
}
