import { CHALK_MARK } from "@q9labsai/chalk-assets/mark";

/** The B2 chalk stick with its dust, in the text colour. */
export function ChalkMark() {
  return (
    <svg viewBox={`0 0 ${CHALK_MARK.viewBox} ${CHALK_MARK.viewBox}`} aria-hidden="true" focusable="false">
      <g transform={`rotate(${CHALK_MARK.rotation} 24 24)`} fill="currentColor">
        <path d={CHALK_MARK.stick} />
        <path d={CHALK_MARK.cap} opacity={CHALK_MARK.capOpacity} />
      </g>
      {CHALK_MARK.dust.map(([cx, cy, r, opacity]) => (
        <circle key={cx} cx={cx} cy={cy} r={r} fill="currentColor" opacity={opacity} />
      ))}
    </svg>
  );
}

/** The mark and the wordmark. Its size follows the font size of `.lockup`. */
export function Lockup() {
  return (
    <span className="lockup">
      <ChalkMark />
      <b>chalk</b>
    </span>
  );
}
