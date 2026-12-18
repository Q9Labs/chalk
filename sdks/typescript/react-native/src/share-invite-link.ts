import { Platform, Share } from "react-native";

/** Opens the system share sheet for a call link. iOS shares it as a URL, so apps unfold its preview; Android takes it as the message text. */
export function shareInviteLink(link: string): void {
  Share.share(Platform.OS === "ios" ? { url: link } : { message: link }).catch(() => undefined);
}
