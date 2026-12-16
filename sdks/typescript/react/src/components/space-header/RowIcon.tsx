import { GlyphSvg } from "../chalk-ui/MenuIcon";

const GLYPHS = {
  qr: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <path d="M14 14h3v3M21 14v.01M17 21h4v-4M14 21v.01" />
    </>
  ),
  window: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M3 9h18" />
    </>
  ),
  flag: <path d="M5 21V4M5 4h11.5l-2 4 2 4H5" />,
  keyboard: (
    <>
      <rect x="2" y="5" width="20" height="14" rx="2.5" />
      <path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M10 13h4M8 16h8" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  micOff: (
    <>
      <path d="M3 3l18 18" />
      <path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V6a3 3 0 0 0-5.9-.8M5 11a7 7 0 0 0 11.2 5.6M19 11a7 7 0 0 1-.6 2.8M12 18v3" />
    </>
  ),
  bell: <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0" />,
  // A gauge turned down: the call spends less data.
  dataSaver: (
    <>
      <path d="M4.6 18a9 9 0 1 1 14.8 0" />
      <path d="M12 13.5 8 10" />
      <circle cx="12" cy="14" r="1" />
    </>
  ),
};

/** Glyphs for the call menu rows; they ship with the menu, not with the header. */
export function RowIcon({ name }: { readonly name: keyof typeof GLYPHS }) {
  return <GlyphSvg>{GLYPHS[name]}</GlyphSvg>;
}
