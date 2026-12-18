/**
 * The Chalk mark, direction B2: one chalk stick leaning toward the word, with its dust falling away
 * behind it. This is the only place it is drawn. The mobile app, the site and
 * both `scripts/brand-assets.ts` icon generators read it, so a logo swap is one change here.
 */
export const CHALK_MARK = {
  viewBox: 48,
  rotation: 28,
  stick: "M18 8h12v28a6 6 0 0 1-12 0z",
  cap: "M18 8h12l-1.5 4.5h-9z",
  capOpacity: 0.45,
  /** Chalk dust as x, y, radius and opacity. */
  dust: [
    [10.5, 41.5, 1.7, 0.55],
    [6.5, 37, 1.2, 0.4],
    [4, 43.5, 0.85, 0.28],
  ],
} as const;

/** The app icon's plate and the mark's colour on it. */
export const CHALK_ICON_COLORS = { plate: "#16181c", mark: "#f1f0ea" } as const;

/** The mark as SVG markup in a 48-unit box, in one colour. */
export function chalkMarkSvgBody(color: string): string {
  const dust = CHALK_MARK.dust.map(([x, y, r, o]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" opacity="${o}"/>`).join("");
  return `<g transform="rotate(${CHALK_MARK.rotation} 24 24)"><path d="${CHALK_MARK.stick}" fill="${color}"/><path d="${CHALK_MARK.cap}" fill="${color}" opacity="${CHALK_MARK.capOpacity}"/></g>${dust}`;
}
