import { useCallback } from "react";
import type { ViewStyle } from "react-native";
import { useAnimatedStyle, useSharedValue, withTiming, type AnimatedStyle, type EntryExitAnimationFunction } from "react-native-reanimated";
import { timings } from "./motion";

/**
 * A new tile fades in from 97 % scale over 220 ms, from its first layout. Reanimated's own `entering` can't do this next
 * to `exiting`: a view that leaves while it still enters is sometimes never removed, and stays behind the other tiles.
 */
export function useTileEntering(): { readonly style: AnimatedStyle<ViewStyle>; readonly onLayout: () => void } {
  const shown = useSharedValue(0);
  const style = useAnimatedStyle(() => {
    "worklet";
    return { opacity: shown.value, transform: [{ scale: 0.97 + 0.03 * shown.value }] };
  });
  const onLayout = useCallback(() => {
    shown.value = withTiming(1, timings.enter);
  }, [shown]);
  return { style, onLayout };
}

/** A leaving tile fades out over 160 ms. Pass as `exiting` on an Animated.View. */
export const tileLeaving: EntryExitAnimationFunction = () => {
  "worklet";
  return {
    initialValues: { opacity: 1 },
    animations: { opacity: withTiming(0, timings.leave) },
  };
};
