import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

const testLab = Platform.OS === "android" ? requireOptionalNativeModule<{ isTestLab(): boolean }>("ChalkTestLab") : null;

/** True on a Firebase Test Lab device, which is where Google Play's pre-launch robot taps through the app. */
export const isTestLab: boolean = testLab?.isTestLab() ?? false;
