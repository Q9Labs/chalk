// Node stand-in for expo-network's native module, which can't load outside React Native. Tests pass their own listener source.
export type NetworkState = { readonly type?: string; readonly isConnected?: boolean; readonly isInternetReachable?: boolean };
export function addNetworkStateListener(): { readonly remove: () => void } {
  return { remove: () => undefined };
}
