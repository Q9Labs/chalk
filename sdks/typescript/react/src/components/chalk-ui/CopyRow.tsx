import type { ReactNode } from "react";
import { CopyMorphIcon } from "./ChalkCopyButton";
import { useCopyText } from "./useCopyText";

export function inviteSlug(link: string): string {
  try {
    const { pathname, host } = new URL(link);
    return pathname.split("/").filter(Boolean).at(-1) ?? host;
  } catch {
    return link;
  }
}

/**
 * A call menu row that copies one value in a click: the invite link, or the session ID. The row shows a short form of the value.
 * The label never changes: the copy icon morphs to a check and back, and a polite live region announces the copy.
 */
export function CopyRow({ icon, label, text, shown, copiedText, part, mono }: { readonly icon: ReactNode; readonly label: string; readonly text: string; readonly shown: string; readonly copiedText: string; readonly part: string; readonly mono?: boolean }) {
  const { copied, error, copy } = useCopyText(text);
  return (
    <>
      <button type="button" data-part={part} data-copied={copied} className="chalk-invite-link" onClick={() => void copy()}>
        <span className="chalk-invite-link-lead">{icon}</span>
        <span className="chalk-invite-link-label">{label}</span>
        <span dir="ltr" className="chalk-invite-link-slug" data-mono={mono || undefined}>
          {shown}
        </span>
        <span className="chalk-invite-link-end">
          <CopyMorphIcon copied={copied} size={16} />
        </span>
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {error ? "Could not copy. Try again." : copied ? copiedText : ""}
      </span>
    </>
  );
}
