// Node stand-in for expo-network's native module, which can't load outside React Native. Tests pass their own network source.
export function addNetworkStateListener(): { readonly remove: () => void } {
  return { remove: () => undefined };
}
export async function getNetworkStateAsync(): Promise<{ readonly type: string; readonly isConnected: boolean }> {
  return { type: "UNKNOWN", isConnected: true };
}
export async function getIpAddressAsync(): Promise<string> {
  return "0.0.0.0";
}
