import release from "../../release/manifest.json";
// Expo config files cannot import app source, so the hosts the app also reads live in JSON.
import origins from "./src/lib/origins.json";

// The call's dark canvas, so the launch screen hands over to the first frame without a flash.
const SPLASH_BACKGROUND = "#000000";
// The icon plate from `packages/assets/src/mark.ts` (`CHALK_ICON_COLORS.plate`).
const ICON_PLATE = "#16181c";
// The call's typeface, embedded at build time so the first frame already uses it.
const FIGTREE_WEIGHTS = ["Regular", "Medium", "SemiBold", "Bold"] as const;

const ANDROID_PERMISSIONS = [
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.BLUETOOTH",
  "android.permission.CAMERA",
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION",
  "android.permission.FOREGROUND_SERVICE_MICROPHONE",
  "android.permission.INTERNET",
  "android.permission.MODIFY_AUDIO_SETTINGS",
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.RECORD_AUDIO",
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.VIBRATE",
  "android.permission.WAKE_LOCK",
];

/** Android verifies these hosts as app links: the `/space` path, and the short and four-word call codes. */
function androidIntentFilters(hosts: readonly string[]) {
  return [
    {
      action: "VIEW",
      autoVerify: true,
      category: ["BROWSABLE", "DEFAULT"],
      data: hosts.map((host) => ({ scheme: "https", host, pathPrefix: "/space" })),
    },
    {
      action: "VIEW",
      autoVerify: true,
      category: ["BROWSABLE", "DEFAULT"],
      // Keep the simple short-code rule on the same data element: Android below API 31
      // ignores the advanced four-word rule without claiming every URL on these hosts.
      data: hosts.map((host) => ({ scheme: "https", host, pathPattern: "/...-....-...", pathAdvancedPattern: "/[a-z]+-[a-z]+-[a-z]+-[a-z]+" })),
    },
  ];
}

const buildProfile = process.env.EAS_BUILD_PROFILE ?? process.env.CHALK_APP_VARIANT ?? "development";
const orbURL = buildProfile === "orb" ? process.env.CHALK_MOBILE_ORB_URL : undefined;
if (buildProfile === "orb" && !/^https:\/\/3070-[a-z0-9]+\.instabox\.tech$/u.test(orbURL ?? "")) {
  throw new Error("Orb builds require CHALK_MOBILE_ORB_URL to be the HTTPS web origin printed by orb up.");
}

export default {
  expo: {
    name: "Chalk",
    owner: "q9labs",
    slug: "chalk-mobile",
    scheme: "chalk",
    version: release.version_name,
    // The call turns to landscape; Home stays usable in either.
    orientation: "default",
    icon: "./assets/icon.png",
    userInterfaceStyle: "automatic",
    assetBundlePatterns: ["**/*"],
    experiments: { tsconfigPaths: false },
    plugins: [
      "expo-secure-store",
      ["expo-font", { fonts: FIGTREE_WEIGHTS.map((weight) => `./assets/fonts/Figtree-${weight}.ttf`) }],
      // A8: the mark alone on the call background. `pnpm run brand-assets` renders it and the icons from `packages/assets/src/mark.ts`.
      ["expo-splash-screen", { image: "./assets/splash-mark.png", imageWidth: 112, resizeMode: "contain", backgroundColor: SPLASH_BACKGROUND }],
      "./plugins/with-worklets-legacy-output.js",
      "./plugins/with-ios-scene-lifecycle.js",
    ],
    ios: {
      jsEngine: "jsc",
      supportsTablet: true,
      bundleIdentifier: release.apple.bundle_id,
      buildNumber: release.apple.build_number,
      associatedDomains: origins.webHosts.map((host) => `applinks:${host}`),
      entitlements: { "com.apple.security.application-groups": ["group.ai.q9labs.chalk.mobile"] },
      infoPlist: {
        ITSAppUsesNonExemptEncryption: false,
        NSCameraUsageDescription: "Chalk uses your camera so participants can see you in a call.",
        NSMicrophoneUsageDescription: "Chalk uses your microphone so participants can hear you in a call.",
        // @cloudflare/react-native-webrtc reads these two: the broadcast picker preselects the extension, and the capturer listens on a socket in the shared app group.
        RTCAppGroupIdentifier: "group.ai.q9labs.chalk.mobile",
        RTCScreenSharingExtension: release.apple.screen_share_bundle_id,
        UIBackgroundModes: ["audio", "voip"],
      },
    },
    android: {
      package: release.android.package_name,
      versionCode: release.android.version_code,
      adaptiveIcon: { foregroundImage: "./assets/adaptive-icon.png", monochromeImage: "./assets/adaptive-icon-monochrome.png", backgroundColor: ICON_PLATE },
      intentFilters: androidIntentFilters(origins.webHosts),
      blockedPermissions: ["android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"],
      permissions: ANDROID_PERMISSIONS,
    },
    extra: { buildProfile, apiBaseURL: orbURL ?? origins.productionApiBaseURL, eas: { projectId: "13257936-7f15-4278-8240-33dc4e01297d" } },
  },
};
