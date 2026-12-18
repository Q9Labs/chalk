import Svg, { Circle, G, Path } from "react-native-svg";
import { CHALK_MARK } from "@q9labsai/chalk-assets/mark";

/** The Chalk mark in one colour, `size` points square. Decorative. */
export function ChalkMark({ size, color }: { readonly size: number; readonly color: string }): React.JSX.Element {
  return (
    <Svg accessibilityElementsHidden height={size} importantForAccessibility="no-hide-descendants" viewBox={`0 0 ${CHALK_MARK.viewBox} ${CHALK_MARK.viewBox}`} width={size}>
      <G rotation={CHALK_MARK.rotation} originX={CHALK_MARK.viewBox / 2} originY={CHALK_MARK.viewBox / 2}>
        <Path d={CHALK_MARK.stick} fill={color} />
        <Path d={CHALK_MARK.cap} fill={color} opacity={CHALK_MARK.capOpacity} />
      </G>
      {CHALK_MARK.dust.map(([cx, cy, r, opacity]) => (
        <Circle cx={cx} cy={cy} fill={color} key={`${cx},${cy}`} opacity={opacity} r={r} />
      ))}
    </Svg>
  );
}
