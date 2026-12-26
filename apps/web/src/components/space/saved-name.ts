export const displayNameStorageKey = "chalk.display-name";

/** The name to join as that needs no typing: the link's own `?name=`, or the one this browser joined with last. */
export function savedDisplayName(): string {
  const linkName = new URLSearchParams(globalThis.location?.search ?? "").get("name")?.trim();
  if (linkName) return linkName;
  try {
    return globalThis.localStorage.getItem(displayNameStorageKey)?.trim() ?? "";
  } catch {
    return "";
  }
}
