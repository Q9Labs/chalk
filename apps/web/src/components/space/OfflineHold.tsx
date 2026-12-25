import type { ReactNode } from "react";

/** Covers the entrance while the device has no network. The notice ships with the page, because nothing more can load then, so only a surface that is `loaded` stays under it. */
export function OfflineHold({ offline, loaded, children }: { readonly offline: boolean; readonly loaded: boolean; readonly children: ReactNode }) {
  return (
    <div className="relative min-h-0 flex-1">
      {offline && !loaded ? null : (
        <div inert={offline} className="h-full">
          {children}
        </div>
      )}
      {offline ? (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-[color-mix(in_srgb,var(--chalk-app-canvas)_85%,transparent)] px-6 text-[var(--chalk-app-text)]">
          <div role="status" className="flex w-[340px] max-w-full flex-col items-center gap-2 rounded-[var(--corner-2xl)] border border-[var(--chalk-line)] bg-[var(--chalk-surface)] px-7 py-8 text-center">
            <p className="text-(length:--type-lead) font-semibold">You’re offline</p>
            <p className="text-sm leading-[1.4] text-[var(--chalk-soft-text)]">Check your Wi-Fi or mobile data. You’ll join as soon as you’re back online.</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
