export type V1ServerDrain = {
  /** The outage began when Sync closed the live socket to restart or drain (1012), not with a network failure. */
  readonly serverDrain?: boolean;
};
