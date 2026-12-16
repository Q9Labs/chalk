import type { CallDataSaver } from "./space-header-contract";

/** Says why other people's video is paused while Data Saver is on, and turns it off in one press. */
export function DataSaverPill({ dataSaver }: { readonly dataSaver: CallDataSaver }) {
  return (
    <span
      data-part="data-saver-pill"
      className="inline-flex h-7 flex-none items-center gap-(--space-1) rounded-(--corner-pill) border border-[var(--chalk-line-strong)] pr-(--space-1) pl-(--space-3) text-(length:--type-caption) whitespace-nowrap text-[var(--chalk-muted-text)]"
      title="Data Saver is on: other people's video is paused or in low quality to save data"
    >
      Data Saver
      <button type="button" aria-label="Turn off Data Saver" className="grid h-6 w-6 place-items-center rounded-full hover:bg-[var(--chalk-hover)] hover:text-[var(--chalk-text)]" onClick={() => dataSaver.onChange("off")}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="m6 6 12 12M6 18 18 6" />
        </svg>
      </button>
    </span>
  );
}
