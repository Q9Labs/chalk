import { useState } from "react";
import { ActivityIndicator, Image, StyleSheet, View } from "react-native";
import type { Frame } from "../motion/MovingFrame";
import { useTheme } from "../theme/theme";
import { fixed } from "../theme/tokens";

const RETRY_MS = 2_000;

export type PageImageProps = { readonly url: string; readonly label: string; readonly frame: Frame };

/**
 * One page's picture. Render it with a key per page. Its link is signed again every few minutes; the picture keeps the
 * link it loaded with, so a new one does not make the page blink, and takes the latest only when loading failed.
 */
export function PageImage({ url, label, frame }: PageImageProps): React.JSX.Element {
  const { colors } = useTheme();
  const [loading, setLoading] = useState({ url, attempt: 0 });
  const [retry, setRetry] = useState(0);
  if (retry !== loading.attempt) setLoading({ url, attempt: retry });
  const [loaded, setLoaded] = useState(false);
  const tryAgain = () => setTimeout(() => setRetry(loading.attempt + 1), RETRY_MS);
  return (
    <View style={[styles.page, { left: frame.x, top: frame.y, width: frame.width, height: frame.height }, loaded ? styles.paper : null]} testID="file.page">
      <Image accessibilityLabel={label} accessible fadeDuration={0} key={loading.attempt} onError={tryAgain} onLoad={() => setLoaded(true)} resizeMode="contain" source={{ uri: loading.url }} style={StyleSheet.absoluteFill} />
      {loaded ? null : <ActivityIndicator color={colors.textMuted} />}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { position: "absolute", alignItems: "center", justifyContent: "center" },
  paper: { backgroundColor: fixed.paper },
});
