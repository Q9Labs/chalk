// Android 14 and later throw when an app starts a MediaProjection without a running service of type mediaProjection, so a manifest that loses
// this wiring builds and installs, then fails at the first screen share. The library's manifest merges into every app that uses the SDK.
export const screenShareManifest = "sdks/typescript/react-native/android/src/main/AndroidManifest.xml";

const service = "ChalkScreenProjectionService";
const permissions = ["android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION"];

const attribute = (tag, name) => new RegExp(`\\sandroid:${name}\\s*=\\s*"([^"]*)"`, "u").exec(tag)?.[1];
const tags = (xml, name) => xml.match(new RegExp(`<${name}\\s[^>]*>`, "gu")) ?? [];

/** What keeps Android screen sharing from starting, read from the library's manifest. */
export function screenShareWiringErrors(manifest) {
  const xml = manifest.replaceAll(/<!--[\s\S]*?-->/gu, "");
  const errors = [];
  const declared = tags(xml, "service").find((tag) => attribute(tag, "name")?.split(".").at(-1) === service);
  if (!declared) errors.push(`${screenShareManifest}: declare <service android:name=".${service}" android:foregroundServiceType="mediaProjection">, or Android screen sharing cannot start`);
  else if (!(attribute(declared, "foregroundServiceType") ?? "").split("|").includes("mediaProjection")) errors.push(`${screenShareManifest}: ${service} needs android:foregroundServiceType="mediaProjection", or Android 14 and later refuse the screen share`);
  const granted = new Set(tags(xml, "uses-permission").map((tag) => attribute(tag, "name")));
  for (const permission of permissions) if (!granted.has(permission)) errors.push(`${screenShareManifest}: add <uses-permission android:name="${permission}" />, which ${service} needs`);
  return errors;
}
