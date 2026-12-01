export class V1SyncError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "V1SyncError";
  }
}
/** The token callback failed because access was refused for good, not because it could not be reached. */
export function syncAccessRefused(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "access.invalid";
}
