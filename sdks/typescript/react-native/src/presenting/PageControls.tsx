import { useContext } from "react";
import { StyleSheet, View } from "react-native";
import { LandscapeControlsContext } from "../frame/call-controls";
import { ChalkText } from "../primitives/ChalkText";
import { IconButton } from "../primitives/IconButton";
import { PillButton } from "../primitives/PillButton";
import { useTheme } from "../theme/theme";
import { corners, sizes, space } from "../theme/tokens";

const INSET = space[2];

/** What the controls cover of the tile. On its side the call's header and dock lie over the stage as well. */
export function useControlInsets(): { readonly top: number; readonly bottom: number } {
  const landscape = useContext(LandscapeControlsContext);
  return { top: landscape ? 44 + INSET : INSET, bottom: Math.max(sizes.control + 2 * INSET, landscape ? sizes.dockPhone + 2 + INSET : 0) };
}

export type PageControlsProps = {
  readonly page: number;
  readonly pageCount: number;
  readonly onTurn: (page: number) => void;
  /** Set while this person looks somewhere else than the presenter. */
  readonly back?: { readonly presenterName: string; readonly onPress: () => void };
};

/** Page turns and the way back to the presenter, at the bottom of the file; beside the dock when the device is on its side. */
export function PageControls({ page, pageCount, onTurn, back }: PageControlsProps): React.JSX.Element {
  const { colors, elevation } = useTheme();
  const landscape = useContext(LandscapeControlsContext);
  const lifted = { boxShadow: elevation.popover };
  return (
    <View pointerEvents="box-none" style={[styles.row, landscape ? styles.corner : styles.middle]}>
      {back ? (
        <View style={[styles.pill, lifted]}>
          <PillButton icon="left" label={`Back to ${back.presenterName}`} onPress={back.onPress} size="card" testID="file.back" />
        </View>
      ) : null}
      {pageCount > 1 ? (
        <View style={[styles.pill, lifted, { backgroundColor: colors.hover }]}>
          <IconButton accessibilityLabel="Previous page" disabled={page <= 1} icon="left" onPress={() => onTurn(page - 1)} testID="file.previous" tone="ghost" />
          <View accessibilityLabel={`Page ${page} of ${pageCount}`} accessibilityLiveRegion="polite" accessible>
            <ChalkText tabular testID="file.count" variant="button">{`${page} / ${pageCount}`}</ChalkText>
          </View>
          <IconButton accessibilityLabel="Next page" disabled={page >= pageCount} icon="right" onPress={() => onTurn(page + 1)} testID="file.next" tone="ghost" />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { position: "absolute", left: INSET, right: INSET, bottom: INSET, gap: INSET },
  middle: { flexDirection: "row", flexWrap: "wrap-reverse", justifyContent: "center" },
  corner: { alignItems: "flex-start" },
  pill: { flexDirection: "row", alignItems: "center", borderRadius: corners.pill },
});
