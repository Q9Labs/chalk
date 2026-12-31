import { useEffect, useState } from "react";
import { useReducedMotion } from "react-native-reanimated";
import type { Frame } from "../motion/MovingFrame";

/** The part of the way left that one frame covers, as on the web. */
const GLIDE = 0.2;
const SAME_PT = 0.5;

/**
 * Moves the page to where the presenter looks instead of jumping there. The presenter's place arrives a few times a
 * second, so each glide usually runs into the next. `surface` names what must stay the same for that: another page, or a
 * tile of another size, is shown at once. The ink over the page is drawn at the same frame, so both move together.
 */
export function useGlide(target: Frame, surface: string, follows: boolean): Frame {
  const instant = useReducedMotion() || !follows;
  const [glide, setGlide] = useState({ target, surface, shown: target });
  if (glide.surface !== surface || !sameFrame(glide.target, target, 0)) setGlide({ target, surface, shown: instant || glide.surface !== surface ? target : glide.shown });
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [animation] Steps the page and the ink over it together, one display frame at a time, until they arrive.
  useEffect(() => {
    if (sameFrame(glide.shown, glide.target, 0)) return;
    const step = requestAnimationFrame(() => setGlide((current) => ({ ...current, shown: closer(current.shown, current.target) })));
    return () => cancelAnimationFrame(step);
  }, [glide]);
  return glide.shown;
}

export function closer(from: Frame, to: Frame): Frame {
  if (sameFrame(from, to, SAME_PT)) return to;
  const part = (a: number, b: number) => a + (b - a) * GLIDE;
  return { x: part(from.x, to.x), y: part(from.y, to.y), width: part(from.width, to.width), height: part(from.height, to.height) };
}

function sameFrame(a: Frame, b: Frame, within: number): boolean {
  return Math.abs(a.x - b.x) <= within && Math.abs(a.y - b.y) <= within && Math.abs(a.width - b.width) <= within && Math.abs(a.height - b.height) <= within;
}
